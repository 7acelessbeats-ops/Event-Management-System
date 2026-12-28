terraform {
  required_version = ">= 1.9"
  # State bucket/table are created once by hand per account; pass with -backend-config.
  backend "s3" {
    key     = "event-platform/staging/terraform.tfstate"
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

  env                 = "staging"
  vpc_cidr            = "10.30.0.0/16"
  node_instance_types = ["m6i.large"]
  node_min            = 2
  node_max            = 4
  db_instance_class   = "db.r6g.large"
  db_instances        = 1
  redis_node_type     = "cache.r6g.large"
  redis_shards        = 1
  deletion_protection = true
}

output "platform" {
  value = module.platform
}