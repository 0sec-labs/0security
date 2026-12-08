import { isMap, parseAllDocuments, visit } from "yaml";

export const MAX_IAC_YAML_BYTES = 64 * 1024;

const kubernetesKinds = new Set([
  "Deployment", "StatefulSet", "DaemonSet", "Pod", "Job", "CronJob", "Service", "Ingress",
  "NetworkPolicy", "Role", "ClusterRole", "RoleBinding", "ClusterRoleBinding", "ServiceAccount",
  "HorizontalPodAutoscaler", "PodDisruptionBudget", "PersistentVolumeClaim",
]);

const cloudFormationTypes = new Set([
  "AWS::S3::Bucket", "AWS::S3::BucketPolicy", "AWS::EC2::VPC", "AWS::EC2::Subnet", "AWS::EC2::SecurityGroup",
  "AWS::EC2::SecurityGroupIngress", "AWS::EC2::SecurityGroupEgress", "AWS::EC2::Route", "AWS::EC2::RouteTable",
  "AWS::IAM::Role", "AWS::IAM::Policy", "AWS::IAM::ManagedPolicy", "AWS::Lambda::Function", "AWS::Lambda::Permission",
  "AWS::ECS::Cluster", "AWS::ECS::Service", "AWS::ECS::TaskDefinition", "AWS::EKS::Cluster",
  "AWS::RDS::DBInstance", "AWS::RDS::DBCluster", "AWS::DynamoDB::Table", "AWS::CloudWatch::Alarm",
  "AWS::Logs::LogGroup", "AWS::SNS::Topic", "AWS::SQS::Queue", "AWS::SQS::QueuePolicy",
]);

export function isIaCYamlPath(path: string): boolean {
  return /\.ya?ml$/i.test(path);
}

/** Admit explicit IaC documents using syntax only. No tags, aliases, or schemas are evaluated. */
export function isReviewableIaCYaml(text: string): boolean {
  if (Buffer.byteLength(text) > MAX_IAC_YAML_BYTES || text.includes("\0")
      || !/^(?:apiVersion|AWSTemplateFormatVersion):/m.test(text)) return false;
  try {
    const documents = parseAllDocuments(text, { schema: "core", strict: true });
    return documents.length > 0 && documents.every(doc => {
      if (doc.errors.length || !isMap(doc.contents)) return false;
      let hasAlias = false;
      visit(doc, { Alias() { hasAlias = true; return visit.BREAK; } });
      if (hasAlias) return false;
      const version = doc.get("apiVersion");
      const kind = doc.get("kind");
      if (typeof version === "string" && /^(?:apps|batch|networking\.k8s\.io|rbac\.authorization\.k8s\.io|autoscaling|policy)\/v[1-9][0-9]*(?:(?:alpha|beta)[1-9][0-9]*)?$|^v1$/.test(version)
          && typeof kind === "string" && kubernetesKinds.has(kind) && isMap(doc.get("metadata"))) return true;
      const resources = doc.get("Resources");
      const parameters = doc.get("Parameters");
      return doc.get("AWSTemplateFormatVersion") === "2010-09-09" && isMap(resources) && resources.items.length > 0
        && (parameters === undefined || (isMap(parameters) && parameters.items.every(({ value }) => isMap(value) && !(value.get("NoEcho") === true && value.has("Default")))))
        && resources.items.every(({ value }) => {
          const type = isMap(value) ? value.get("Type") : undefined;
          return typeof type === "string" && cloudFormationTypes.has(type);
        });
    });
  } catch { return false; }
}
