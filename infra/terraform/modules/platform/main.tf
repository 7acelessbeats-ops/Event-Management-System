terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
}

locals {
  name = "ep-${var.env}"
  tags = merge({ project = "event-platform", env = var.env, managed_by = "terraform" }, var.tags)
  azs  = slice(data.aws_availability_zones.this.names, 0, 3)
}

data "aws_availability_zones" "this" {
  state = "available"
}

# ---------------------------------------------------------------- network
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 5.16"

  name             = local.name
  cidr             = var.vpc_cidr
  azs              = local.azs
  private_subnets  = [for i, _ in local.azs : cidrsubnet(var.vpc_cidr, 4, i)]
  public_subnets   = [for i, _ in local.azs : cidrsubnet(var.vpc_cidr, 8, 48 + i)]
  database_subnets = [for i, _ in local.azs : cidrsubnet(var.vpc_cidr, 8, 64 + i)]

  enable_nat_gateway     = true
  single_nat_gateway     = var.env != "prod"
  one_nat_gateway_per_az = var.env == "prod"

  create_database_subnet_group = true

  private_subnet_tags = { "kubernetes.io/role/internal-elb" = "1" }
  public_subnet_tags  = { "kubernetes.io/role/elb" = "1" }
  tags                = local.tags
}

# ---------------------------------------------------------------- encryption
resource "aws_kms_key" "data" {
  description             = "${local.name} data at rest (DB, Redis, S3, secrets)"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = local.tags
}

resource "aws_kms_alias" "data" {
  name          = "alias/${local.name}-data"
  target_key_id = aws_kms_key.data.key_id
}

# Separate key for ticket secrets (envelope encryption, design.md §5.3).
resource "aws_kms_key" "tickets" {
  description             = "${local.name} ticket QR secrets"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = local.tags
}

resource "aws_kms_alias" "tickets" {
  name          = "alias/${local.name}-tickets"
  target_key_id = aws_kms_key.tickets.key_id
}

# ---------------------------------------------------------------- kubernetes
module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 20.31"

  cluster_name                   = local.name
  cluster_version                = var.eks_version
  vpc_id                         = module.vpc.vpc_id
  subnet_ids                     = module.vpc.private_subnets
  cluster_endpoint_public_access = var.env != "prod"
  enable_irsa                    = true

  cluster_encryption_config = {
    resources        = ["secrets"]
    provider_key_arn = aws_kms_key.data.arn
  }

  eks_managed_node_groups = {
    general = {
      instance_types = var.node_instance_types
      min_size       = var.node_min
      max_size       = var.node_max
      desired_size   = var.node_min
    }
  }

  tags = local.tags
}

# ---------------------------------------------------------------- postgres
resource "aws_security_group" "db" {
  name   = "${local.name}-db"
  vpc_id = module.vpc.vpc_id
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [module.eks.node_security_group_id]
  }
  tags = local.tags
}

resource "aws_rds_cluster_parameter_group" "pg" {
  name   = "${local.name}-pg16"
  family = "aurora-postgresql16"
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  # Needed later for Debezium CDC → ClickHouse (Wave 3.2.6).
  parameter {
    name         = "rds.logical_replication"
    value        = "1"
    apply_method = "pending-reboot"
  }
  tags = local.tags
}

resource "aws_rds_cluster" "pg" {
  cluster_identifier              = local.name
  engine                          = "aurora-postgresql"
  engine_version                  = "16.4"
  database_name                   = "ep"
  master_username                 = "ep_admin"
  manage_master_user_password     = true
  master_user_secret_kms_key_id   = aws_kms_key.data.arn
  db_subnet_group_name            = module.vpc.database_subnet_group_name
  vpc_security_group_ids          = [aws_security_group.db.id]
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.pg.name
  storage_encrypted               = true
  kms_key_id                      = aws_kms_key.data.arn
  backup_retention_period         = 30 # PITR 30 days (Req 7.2.3)
  preferred_backup_window         = "01:00-02:00"
  deletion_protection             = var.deletion_protection
  skip_final_snapshot             = !var.deletion_protection
  final_snapshot_identifier       = var.deletion_protection ? "${local.name}-final" : null
  enabled_cloudwatch_logs_exports = ["postgresql"]
  tags                            = local.tags
}

resource "aws_rds_cluster_instance" "pg" {
  count                        = var.db_instances
  identifier                   = "${local.name}-${count.index}"
  cluster_identifier           = aws_rds_cluster.pg.id
  instance_class               = var.db_instance_class
  engine                       = aws_rds_cluster.pg.engine
  engine_version               = aws_rds_cluster.pg.engine_version
  performance_insights_enabled = true
  tags                         = local.tags
}

# ---------------------------------------------------------------- redis
resource "aws_security_group" "redis" {
  name   = "${local.name}-redis"
  vpc_id = module.vpc.vpc_id
  ingress {
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [module.eks.node_security_group_id]
  }
  tags = local.tags
}

resource "aws_elasticache_subnet_group" "redis" {
  name       = "${local.name}-redis"
  subnet_ids = module.vpc.private_subnets
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id       = "${local.name}-redis"
  description                = "Holds, waiting room, rate limits, BullMQ"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = var.redis_node_type
  num_node_groups            = var.redis_shards
  replicas_per_node_group    = 1
  automatic_failover_enabled = true
  multi_az_enabled           = true
  subnet_group_name          = aws_elasticache_subnet_group.redis.name
  security_group_ids         = [aws_security_group.redis.id]
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true
  kms_key_id                 = aws_kms_key.data.arn
  snapshot_retention_limit   = 3
  tags                       = local.tags
}

# ---------------------------------------------------------------- storage
resource "aws_s3_bucket" "files" {
  bucket = "${local.name}-files"
  tags   = local.tags
}

resource "aws_s3_bucket_public_access_block" "files" {
  bucket                  = aws_s3_bucket.files.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "files" {
  bucket = aws_s3_bucket.files.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.data.arn
    }
  }
}

resource "aws_s3_bucket_versioning" "files" {
  bucket = aws_s3_bucket.files.id
  versioning_configuration {
    status = "Enabled"
  }
}

# ---------------------------------------------------------------- secrets (values set out of band)
locals {
  secret_names = [
    "whatsapp/app-secret",
    "whatsapp/access-token",
    "whatsapp/flows-private-key",
    "payments/stripe",
    "payments/payfast",
    "tickets/static-qr-signing-key",
  ]
}

resource "aws_secretsmanager_secret" "app" {
  for_each   = toset(local.secret_names)
  name       = "${local.name}/${each.value}"
  kms_key_id = aws_kms_key.data.arn
  tags       = local.tags
}

# NATS JetStream runs on EKS via Helm (deploy/helm, Wave 1.0 follow-up), using gp3 volumes.
