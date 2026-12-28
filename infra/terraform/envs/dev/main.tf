terraform {
  required_version = ">= 1.9"
  # State bucket/table are created once by hand per account; pass with -backend-config.
  backend "s3" {
    key     = "event-platform/dev/terraform.tfstate"
    region  = "af-south-1"
    encrypt = true
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
}

provider "aws" {
  region = "af-south-1"
}

module "platform" {
  source = "../../modules/platform"

  env                 = "dev"
  vpc_cidr            = "10.20.0.0/16"
  node_instance_types = ["t3.large"]
  node_min            = 1
  node_max            = 3
  db_instance_class   = "db.t4g.medium"
  db_instances        = 1
  redis_node_type     = "cache.t4g.small"
  redis_shards        = 1
  deletion_protection = false
}

output "platform" {
  value = module.platform
}