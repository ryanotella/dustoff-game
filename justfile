# DUSTOFF dev tasks

# Install dependencies
install:
    npm install

alias server := serve

# Serve the game and multiplayer relay on http://localhost:8080 (PORT/SEED env vars optional; RES=1 for classic chunky cells, TERRAIN=hilly for hillier ground)
serve:
    node server/server.js

# Headless smoke + feature tests (uses installed Google Chrome); screenshots land in .scratch/
test:
    node tests/smoke.js
    RES=1 node tests/features.js
    RES=2 node tests/features.js

# Create/update the AWS hosting (S3 + CloudFront) in the personal account; needs `aws login`
infra-apply:
    #!/usr/bin/env bash
    set -euo pipefail
    eval "$(aws configure export-credentials --format env)"  # tofu's AWS provider can't read `aws login` sessions
    cd infra && terragrunt apply --backend-bootstrap

# Upload index.html + src/ to S3 and invalidate CloudFront; prints the URL
deploy:
    #!/usr/bin/env bash
    set -euo pipefail
    eval "$(aws configure export-credentials --format env)"  # tofu's AWS provider can't read `aws login` sessions
    cd infra
    bucket=$(terragrunt output -raw bucket_name)
    dist=$(terragrunt output -raw distribution_id)
    url=$(terragrunt output -raw url)
    cd ..
    just publish "$bucket" "$dist"
    echo "$url"

# Upload index.html + src/ to a bucket and invalidate a distribution, with whatever AWS credentials are in the environment (used by `deploy` and CI)
publish bucket distribution:
    aws s3 cp index.html "s3://{{bucket}}/index.html" --cache-control "public,max-age=60,must-revalidate"
    aws s3 sync src "s3://{{bucket}}/src" --delete --cache-control "public,max-age=60,must-revalidate"
    aws cloudfront create-invalidation --distribution-id "{{distribution}}" --paths "/*" --query Invalidation.Id --output text
