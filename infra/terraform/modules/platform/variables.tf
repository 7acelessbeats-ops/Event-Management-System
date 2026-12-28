variable "env" {
  description = "Environment name: dev, staging or prod."
  type        = string
}

variable "region" {
  description = "Primary AWS region. af-south-1 (Cape Town) for POPIA data residency."
  type        = string
  default     = "af-south-1"
}

variable "vpc_cidr" {
  type    = string
  default = "10.20.0.0/16"
}

variable "eks_version" {
  type    = string
  default = "1.31"
}

variable "node_instance_types" {
  type    = list(string)
  default = ["m6i.large"]
}

variable "node_min" {
  type    = number
  default = 2
}

variable "node_max" {
  type    = number
  default = 6
}

variable "db_instance_class" {
  type    = string
  default = "db.r6g.large"
}

variable "db_instances" {
  description = "Aurora instances (1 writer + N-1 readers)."
  type        = number
  default     = 2
}

variable "redis_node_type" {
  type    = string
  default = "cache.r6g.large"
}

variable "redis_shards" {
  type    = number
  default = 2
}

variable "deletion_protection" {
  type    = bool
  default = true
}

variable "tags" {
  type    = map(string)
  default = {}
}
