// mcp-ops/tools/compute.js — EC2, ECS, Lambda, EKS, ELB, AutoScaling, OpenSearch (10 tools)
"use strict";

const CATEGORY = {
  name: "Compute",
  description:
    "Inventory and inspect compute resources across EC2, ECS, Lambda, EKS, " +
    "OpenSearch, ALB/NLB, and Auto Scaling. List instances, describe ECS services " +
    "and task counts, enumerate Lambda functions, inspect EKS clusters, check " +
    "load balancer and target health, and review Auto Scaling group capacity.",
};

const { z } = require("zod");
const { DescribeInstancesCommand } = require("@aws-sdk/client-ec2");
const {
  DescribeServicesCommand,
  ListServicesCommand,
  ListClustersCommand,
} = require("@aws-sdk/client-ecs");
const {
  ListFunctionsCommand,
  GetFunctionCommand,
} = require("@aws-sdk/client-lambda");
const {
  DescribeDomainsCommand,
  ListDomainNamesCommand,
} = require("@aws-sdk/client-opensearch");
const {
  DescribeLoadBalancersCommand,
  DescribeTargetHealthCommand,
} = require("@aws-sdk/client-elastic-load-balancing-v2");
const {
  DescribeAutoScalingGroupsCommand,
} = require("@aws-sdk/client-auto-scaling");
const {
  ListClustersCommand: EKSListClustersCommand,
  DescribeClusterCommand,
} = require("@aws-sdk/client-eks");

// ─── Implementation functions ────────────────────────────────────────────────

async function describeInstances(ec2, args) {
  const params = {};
  if (args.filters) {
    params.Filters = Object.entries(args.filters).map(([name, values]) => ({
      Name: name,
      Values: Array.isArray(values) ? values : [values],
    }));
  }
  const result = await ec2.send(new DescribeInstancesCommand(params));
  const instances = [];
  for (const reservation of result.Reservations || []) {
    for (const inst of reservation.Instances || []) {
      const nameTag = (inst.Tags || []).find((t) => t.Key === "Name");
      instances.push({
        id: inst.InstanceId,
        state: inst.State.Name,
        type: inst.InstanceType,
        name: nameTag ? nameTag.Value : "",
        az: inst.Placement ? inst.Placement.AvailabilityZone : "",
        private_ip: inst.PrivateIpAddress,
        public_ip: inst.PublicIpAddress || "",
        launch_time: inst.LaunchTime,
        tags: (inst.Tags || []).reduce((acc, t) => {
          acc[t.Key] = t.Value;
          return acc;
        }, {}),
      });
    }
  }
  return { count: instances.length, instances: instances };
}

async function describeServices(ecs, args) {
  const { cluster } = args;

  let clusterArns;
  if (cluster) {
    clusterArns = [cluster];
  } else {
    const listResult = await ecs.send(new ListClustersCommand({}));
    clusterArns = listResult.clusterArns || [];
  }

  const services = [];
  for (const clusterArn of clusterArns) {
    const listSvc = await ecs.send(
      new ListServicesCommand({ cluster: clusterArn })
    );
    if (!listSvc.serviceArns || listSvc.serviceArns.length === 0) continue;

    const describeSvc = await ecs.send(
      new DescribeServicesCommand({
        cluster: clusterArn,
        services: listSvc.serviceArns,
      })
    );
    for (const svc of describeSvc.services || []) {
      services.push({
        cluster: clusterArn.split("/").pop(),
        name: svc.serviceName,
        status: svc.status,
        desired: svc.desiredCount,
        running: svc.runningCount,
        pending: svc.pendingCount,
        launch_type: svc.launchType,
        task_definition: svc.taskDefinition
          ? svc.taskDefinition.split("/").pop()
          : "",
      });
    }
  }
  return { count: services.length, services: services };
}

async function listFunctions(lambda) {
  const result = await lambda.send(new ListFunctionsCommand({}));
  const functions = (result.Functions || []).map((f) => ({
    name: f.FunctionName,
    runtime: f.Runtime,
    memory: f.MemorySize,
    timeout: f.Timeout,
    last_modified: f.LastModified,
    handler: f.Handler,
    code_size: f.CodeSize,
  }));
  return { count: functions.length, functions: functions };
}

async function describeFunction(lambda, args) {
  const { function_name } = args;
  const result = await lambda.send(
    new GetFunctionCommand({ FunctionName: function_name })
  );
  const config = result.Configuration || {};
  return {
    name: config.FunctionName,
    runtime: config.Runtime,
    handler: config.Handler,
    memory: config.MemorySize,
    timeout: config.Timeout,
    last_modified: config.LastModified,
    code_size: config.CodeSize,
    state: config.State,
    role: config.Role,
    environment: config.Environment ? config.Environment.Variables : {},
    layers: (config.Layers || []).map((l) => l.Arn),
  };
}

async function describeDomains(opensearch, args) {
  let domainNames;
  if (args.domain_name) {
    domainNames = [args.domain_name];
  } else {
    const listResult = await opensearch.send(new ListDomainNamesCommand({}));
    domainNames = (listResult.DomainNames || []).map((d) => d.DomainName);
  }

  if (domainNames.length === 0) {
    return { count: 0, domains: [] };
  }

  const result = await opensearch.send(
    new DescribeDomainsCommand({ DomainNames: domainNames })
  );
  const domains = (result.DomainStatusList || []).map((d) => ({
    name: d.DomainName,
    endpoint: d.Endpoints
      ? Object.values(d.Endpoints)[0]
      : d.Endpoint || "",
    engine_version: d.EngineVersion,
    instance_type: d.ClusterConfig
      ? d.ClusterConfig.InstanceType
      : "",
    instance_count: d.ClusterConfig
      ? d.ClusterConfig.InstanceCount
      : 0,
    processing: d.Processing,
    created: d.Created,
  }));
  return { count: domains.length, domains: domains };
}

async function describeLoadBalancers(elbv2) {
  const result = await elbv2.send(new DescribeLoadBalancersCommand({}));
  const lbs = (result.LoadBalancers || []).map((lb) => ({
    name: lb.LoadBalancerName,
    dns_name: lb.DNSName,
    type: lb.Type,
    scheme: lb.Scheme,
    state: lb.State ? lb.State.Code : "",
    vpc_id: lb.VpcId,
    az: (lb.AvailabilityZones || []).map((az) => az.ZoneName),
    created: lb.CreatedTime,
  }));
  return { count: lbs.length, load_balancers: lbs };
}

async function describeTargetHealth(elbv2, args) {
  const { target_group_arn } = args;
  const result = await elbv2.send(
    new DescribeTargetHealthCommand({ TargetGroupArn: target_group_arn })
  );
  const targets = (result.TargetHealthDescriptions || []).map((t) => ({
    target_id: t.Target ? t.Target.Id : "",
    port: t.Target ? t.Target.Port : 0,
    health_state: t.TargetHealth ? t.TargetHealth.State : "",
    reason: t.TargetHealth ? t.TargetHealth.Reason : "",
    description: t.TargetHealth ? t.TargetHealth.Description : "",
  }));
  return { target_group_arn: target_group_arn, count: targets.length, targets: targets };
}

async function describeAutoScalingGroups(autoscaling) {
  const result = await autoscaling.send(
    new DescribeAutoScalingGroupsCommand({})
  );
  const groups = (result.AutoScalingGroups || []).map((g) => ({
    name: g.AutoScalingGroupName,
    desired_capacity: g.DesiredCapacity,
    min_size: g.MinSize,
    max_size: g.MaxSize,
    instances: (g.Instances || []).length,
    health_check_type: g.HealthCheckType,
    az: g.AvailabilityZones,
    status: g.Status || "active",
    created: g.CreatedTime,
  }));
  return { count: groups.length, auto_scaling_groups: groups };
}

async function listEKSClusters(eks) {
  const result = await eks.send(new EKSListClustersCommand({}));
  const clusters = result.clusters || [];
  return { count: clusters.length, clusters: clusters };
}

async function describeCluster(eks, args) {
  const { cluster_name } = args;
  const result = await eks.send(
    new DescribeClusterCommand({ name: cluster_name })
  );
  const c = result.cluster || {};
  return {
    name: c.name,
    arn: c.arn,
    status: c.status,
    version: c.version,
    platform_version: c.platformVersion,
    endpoint: c.endpoint,
    role_arn: c.roleArn,
    vpc_config: c.resourcesVpcConfig
      ? {
          subnet_ids: c.resourcesVpcConfig.subnetIds,
          security_group_ids: c.resourcesVpcConfig.securityGroupIds,
          public_access: c.resourcesVpcConfig.endpointPublicAccess,
          private_access: c.resourcesVpcConfig.endpointPrivateAccess,
        }
      : {},
    created: c.createdAt,
  };
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { ec2, ecs, lambda, elbv2, autoscaling, opensearch, eks } = clients;

  server.tool(
    "describe_instances",
    "List EC2 instances with state, type, name, and tags",
    {
      filters: z.record(z.string()).optional().describe('Optional EC2 filters as key-value pairs (e.g. {"instance-state-name": "running"})'),
    },
    async ({ filters }) => {
      const result = await describeInstances(ec2, { filters });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_services",
    "List ECS services with task counts and status",
    {
      cluster: z.string().optional().describe("ECS cluster name or ARN (optional — lists all clusters if omitted)"),
    },
    async ({ cluster }) => {
      const result = await describeServices(ecs, { cluster });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "list_functions",
    "List Lambda functions with runtime, memory, and last modified",
    {},
    async () => {
      const result = await listFunctions(lambda);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_function",
    "Get details of a single Lambda function",
    {
      function_name: z.string().describe("Lambda function name or ARN"),
    },
    async ({ function_name }) => {
      const result = await describeFunction(lambda, { function_name });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_domains",
    "Get OpenSearch domain health and configuration",
    {
      domain_name: z.string().optional().describe("Specific domain name (optional — lists all if omitted)"),
    },
    async ({ domain_name }) => {
      const result = await describeDomains(opensearch, { domain_name });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_load_balancers",
    "List Application Load Balancers with DNS name, state, and type",
    {},
    async () => {
      const result = await describeLoadBalancers(elbv2);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_target_health",
    "Get target health status for a target group",
    {
      target_group_arn: z.string().describe("Target group ARN"),
    },
    async ({ target_group_arn }) => {
      const result = await describeTargetHealth(elbv2, { target_group_arn });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_auto_scaling_groups",
    "List Auto Scaling groups with desired, min, and max capacity",
    {},
    async () => {
      const result = await describeAutoScalingGroups(autoscaling);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "list_clusters",
    "List EKS clusters",
    {},
    async () => {
      const result = await listEKSClusters(eks);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_cluster",
    "Get details of an EKS cluster",
    {
      cluster_name: z.string().describe("EKS cluster name"),
    },
    async ({ cluster_name }) => {
      const result = await describeCluster(eks, { cluster_name });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

module.exports = { CATEGORY, registerTools };
