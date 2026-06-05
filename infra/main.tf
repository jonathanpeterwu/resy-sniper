terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 5.0" }
  }
}

provider "aws" {
  region = var.aws_region
}

# ---------------------------------------------------------------------------
# Variables
# ---------------------------------------------------------------------------

variable "aws_region" {
  default = "us-east-1"
}

variable "instance_type" {
  default = "t4g.nano"
}

variable "key_name" {
  description = "EC2 key pair name for SSH access"
  type        = string
}

variable "resy_api_key" {
  description = "Resy public API key"
  type        = string
  sensitive   = true
}

variable "notify_email" {
  description = "Email for booking notifications (must be SES-verified)"
  type        = string
  default     = ""
}

# ---------------------------------------------------------------------------
# S3 — state storage (watchlist + odds log)
# ---------------------------------------------------------------------------

resource "aws_s3_bucket" "state" {
  bucket_prefix = "resy-sniper-"
  force_destroy = true
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ---------------------------------------------------------------------------
# SSM Parameter Store — secrets
# ---------------------------------------------------------------------------

resource "aws_ssm_parameter" "api_key" {
  name  = "/resy-sniper/api-key"
  type  = "SecureString"
  value = var.resy_api_key
}

resource "aws_ssm_parameter" "auth_token" {
  name  = "/resy-sniper/auth-token"
  type  = "SecureString"
  value = "PLACEHOLDER"

  lifecycle { ignore_changes = [value] }
}

# ---------------------------------------------------------------------------
# SES — booking notifications
# ---------------------------------------------------------------------------

resource "aws_ses_email_identity" "notify" {
  count = var.notify_email != "" ? 1 : 0
  email = var.notify_email
}

# ---------------------------------------------------------------------------
# IAM role for EC2
# ---------------------------------------------------------------------------

resource "aws_iam_role" "sniper" {
  name = "resy-sniper-ec2"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "sniper" {
  name = "resy-sniper-access"
  role = aws_iam_role.sniper.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "S3State"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"]
        Resource = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]
      },
      {
        Sid      = "SSMSecrets"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = "arn:aws:ssm:${var.aws_region}:*:parameter/resy-sniper/*"
      },
      {
        Sid      = "SES"
        Effect   = "Allow"
        Action   = ["ses:SendEmail"]
        Resource = "*"
      }
    ]
  })
}

resource "aws_iam_instance_profile" "sniper" {
  name = "resy-sniper-ec2"
  role = aws_iam_role.sniper.name
}

# ---------------------------------------------------------------------------
# Security group — outbound only + SSH
# ---------------------------------------------------------------------------

resource "aws_security_group" "sniper" {
  name_prefix = "resy-sniper-"
  description = "resy-sniper: outbound HTTPS + SSH in"

  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
    description = "SSH"
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# ---------------------------------------------------------------------------
# EC2 — t4g.nano (ARM64, ~$3/month)
# ---------------------------------------------------------------------------

data "aws_ami" "al2023_arm" {
  most_recent = true
  owners      = ["amazon"]
  filter {
    name   = "name"
    values = ["al2023-ami-*-arm64"]
  }
  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

resource "aws_instance" "sniper" {
  ami                    = data.aws_ami.al2023_arm.id
  instance_type          = var.instance_type
  key_name               = var.key_name
  iam_instance_profile   = aws_iam_instance_profile.sniper.name
  vpc_security_group_ids = [aws_security_group.sniper.id]

  root_block_device {
    volume_size = 8
    volume_type = "gp3"
  }

  user_data = <<-USERDATA
    #!/bin/bash
    set -euo pipefail

    # Install Node 22
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    dnf install -y nodejs git

    # Clone + build
    mkdir -p /opt/resy-sniper && cd /opt/resy-sniper
    # TODO: replace with your repo URL or ECR image pull
    # git clone https://github.com/you/resy-sniper.git .
    # npm ci && npm run build

    # Create data dir
    mkdir -p /opt/resy-sniper/data

    # Write env file (secrets fetched from SSM at runtime by the app)
    cat > /opt/resy-sniper/.env <<'EOF'
    STORAGE_BACKEND=s3
    S3_BUCKET=${aws_s3_bucket.state.id}
    S3_PREFIX=resy-sniper/
    AUTH_STORE_PATH=/opt/resy-sniper/data/auth.json
    HEALTH_PORT=8080
    POLL_MS=5000
    NOTIFY_EMAIL=${var.notify_email}
    AWS_REGION=${var.aws_region}
    EOF

    # systemd service
    cat > /etc/systemd/system/resy-sniper.service <<'SVC'
    [Unit]
    Description=resy-sniper
    After=network.target

    [Service]
    Type=simple
    WorkingDirectory=/opt/resy-sniper
    EnvironmentFile=/opt/resy-sniper/.env
    ExecStart=/usr/bin/node dist/cli.js run
    Restart=on-failure
    RestartSec=10

    [Install]
    WantedBy=multi-user.target
    SVC

    systemctl daemon-reload
    systemctl enable resy-sniper
    # Don't start yet — need RESY_API_KEY + auth token first
  USERDATA

  tags = { Name = "resy-sniper" }
}

# ---------------------------------------------------------------------------
# Outputs
# ---------------------------------------------------------------------------

output "instance_id" {
  value = aws_instance.sniper.id
}

output "public_ip" {
  value = aws_instance.sniper.public_ip
}

output "s3_bucket" {
  value = aws_s3_bucket.state.id
}

output "ssh_command" {
  value = "ssh -i ~/.ssh/${var.key_name}.pem ec2-user@${aws_instance.sniper.public_ip}"
}

output "set_token_command" {
  value = "ssh ec2-user@${aws_instance.sniper.public_ip} 'cd /opt/resy-sniper && node dist/cli.js auth set YOUR_TOKEN'"
}
