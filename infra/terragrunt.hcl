locals {
  aws_region = "ap-southeast-2"
  account_id = "227409417368"
}

remote_state {
  backend = "s3"
  generate = {
    path      = "backend.tf"
    if_exists = "overwrite_terragrunt"
  }
  config = {
    bucket       = "dustoff-tfstate-${local.account_id}"
    key          = "live/prod/terraform.tfstate"
    region       = local.aws_region
    encrypt      = true
    use_lockfile = true
  }
}

generate "provider" {
  path      = "provider.tf"
  if_exists = "overwrite_terragrunt"
  contents  = <<PROVIDER
provider "aws" {
  region              = "${local.aws_region}"
  allowed_account_ids = ["${local.account_id}"]

  default_tags {
    tags = {
      Project   = "dustoff"
      ManagedBy = "terragrunt"
    }
  }
}
PROVIDER
}

terraform_binary = "tofu"
