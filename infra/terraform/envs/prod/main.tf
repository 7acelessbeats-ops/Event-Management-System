terraform {
  required_version = ">= 1.9"
  # State bucket/table are created once by hand per account; pass with -backend-config.
  backend "s3" {
    key     = "event-platform/prod/terraform.tfstate"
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

  env                 = "prod"
  vpc_cidr            = "10.40.0.0/16"
  node_instance_types = ["m6i.xlarge"]
  node_min            = 3
  node_max            = 12
  db_instance_class   = "db.r6g.xlarge"
  db_instances        = 2
  redis_node_type     = "cache.r6g.large"
  redis_shards        = 3
  deletion_protection = true
}

output "platform" {
  value = module.platform
}