variable "bucket_name" {
  description = "S3 bucket holding the game's static files (index.html + src/)."
  type        = string
  default     = "dustoff-site-227409417368"
}

variable "github_repo" {
  description = "GitHub repo whose Actions workflow may deploy the site (OIDC), as its token's sub claim names it. The repo uses immutable subjects (owner@ownerId/repo@repoId; see `gh api repos/OWNER/REPO/actions/oidc/customization/sub`), which survive renames."
  type        = string
  default     = "ryanotella@276385/dustoff-game@1501456939"
}
