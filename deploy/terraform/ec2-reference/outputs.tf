output "public_ip" {
  description = "Public IP of the instance. Point the DNS record for the domain at it."
  value       = aws_instance.zero.public_ip
}

output "instance_id" {
  description = "Instance ID, for SSM Session Manager and teardown.sh."
  value       = aws_instance.zero.id
}

output "region" {
  description = "Region of the instance and the SSM parameters."
  value       = var.region
}

output "ssm_prefix" {
  description = "SSM path of the console's secrets. teardown.sh deletes every parameter under it."
  value       = var.ssm_prefix
}

output "data_volume_id" {
  description = "Encrypted EBS volume mounted at /data."
  value       = aws_ebs_volume.data.id
}
