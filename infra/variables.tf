variable "bucket_name" {
  description = "S3 bucket holding the game's static files (index.html + src/)."
  type        = string
  default     = "dustoff-site-227409417368"
}

variable "github_repo" {
  description = "GitHub owner/repo whose Actions workflow may deploy the site (OIDC)."
  type        = string
  default     = "ryanotella/dustoff-game"
}
