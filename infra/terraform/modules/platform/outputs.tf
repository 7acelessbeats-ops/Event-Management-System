output "vpc_id" {
  value = module.vpc.vpc_id
}

output "eks_cluster_name" {
  value = module.eks.cluster_name
}

output "db_endpoint" {
  value = aws_rds_cluster.pg.endpoint
}

output "db_reader_endpoint" {
  value = aws_rds_cluster.pg.reader_endpoint
}

output "db_master_secret_arn" {
  value = aws_rds_cluster.pg.master_user_secret[0].secret_arn
}

output "redis_endpoint" {
  value = aws_elasticache_replication_group.redis.configuration_endpoint_address
}

output "files_bucket" {
  value = aws_s3_bucket.files.bucket
}

output "kms_data_key_arn" {
  value = aws_kms_key.data.arn
}

output "kms_tickets_key_arn" {
  value = aws_kms_key.tickets.arn
}

output "secret_arns" {
  value = { for k, s in aws_secretsmanager_secret.app : k => s.arn }
}
