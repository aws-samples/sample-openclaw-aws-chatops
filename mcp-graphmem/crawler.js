// mcp-graphmem/crawler.js — Phase 1A + 1B + 1C + 2 + 3 + 4 crawler
// CommonJS (Lesson #9). Fire-and-forget async crawl. Returns crawlId immediately.
// Condition #1: ALL upsertNode calls include crawledAt.
// Condition #4: Promise.allSettled for Phase 2+3 parallel, each phase has try/catch.
// Condition #10: Promise.allSettled + top-level try/catch per phase, sets state.phases on error.
"use strict";

const { EC2Client,
  DescribeVpcsCommand,
  DescribeSubnetsCommand,
  DescribeInternetGatewaysCommand,
  DescribeNatGatewaysCommand,
  DescribeRouteTablesCommand,
  DescribeSecurityGroupsCommand,
  DescribeSecurityGroupRulesCommand,
  DescribeVpcEndpointsCommand,
  DescribeNetworkInterfacesCommand,
} = require("@aws-sdk/client-ec2");
const { ECSClient,
  ListClustersCommand,
  DescribeClustersCommand,
  ListServicesCommand,
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
} = require("@aws-sdk/client-ecs");
const { LambdaClient,
  ListFunctionsCommand,
} = require("@aws-sdk/client-lambda");
const { ElasticLoadBalancingV2Client,
  DescribeLoadBalancersCommand,
  DescribeTargetGroupsCommand,
  DescribeListenersCommand,
} = require("@aws-sdk/client-elastic-load-balancing-v2");
const { RDSClient,
  DescribeDBInstancesCommand,
  DescribeDBClustersCommand,
} = require("@aws-sdk/client-rds");
const { S3Client,
  ListBucketsCommand,
  GetBucketLocationCommand,
} = require("@aws-sdk/client-s3");
const { DynamoDBClient,
  ListTablesCommand,
  DescribeTableCommand,
} = require("@aws-sdk/client-dynamodb");
const { OpenSearchClient,
  ListDomainNamesCommand,
  DescribeDomainsCommand,
} = require("@aws-sdk/client-opensearch");
const { ElastiCacheClient,
  DescribeCacheClustersCommand,
  DescribeCacheSubnetGroupsCommand,
} = require("@aws-sdk/client-elasticache");
const { EFSClient,
  DescribeFileSystemsCommand,
  DescribeMountTargetsCommand,
} = require("@aws-sdk/client-efs");
const { SQSClient,
  ListQueuesCommand,
  GetQueueAttributesCommand,
} = require("@aws-sdk/client-sqs");
const { SNSClient,
  ListTopicsCommand,
} = require("@aws-sdk/client-sns");
const { IAMClient,
  ListRolesCommand,
  ListAttachedRolePoliciesCommand,
} = require("@aws-sdk/client-iam");
const { KMSClient,
  ListKeysCommand,
  DescribeKeyCommand,
} = require("@aws-sdk/client-kms");
const { SecretsManagerClient,
  ListSecretsCommand,
} = require("@aws-sdk/client-secrets-manager");
const { SSMClient,
  GetParametersByPathCommand,
} = require("@aws-sdk/client-ssm");
const { CloudFrontClient,
  ListDistributionsCommand,
} = require("@aws-sdk/client-cloudfront");
const { Route53Client,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
} = require("@aws-sdk/client-route-53");
const { ACMClient,
  ListCertificatesCommand,
} = require("@aws-sdk/client-acm");
const { EventBridgeClient,
  ListEventBusesCommand,
} = require("@aws-sdk/client-eventbridge");

const graphStore = require("./lib/graph-store");

// Module-level AWS clients — set by init()
let ec2Client = null;
let ecsClient = null;
let lambdaClient = null;
let elbv2Client = null;
let rdsClient = null;
let s3Client = null;
let dynamoClient = null;
let opensearchClient = null;
let elasticacheClient = null;
let efsClient = null;
let sqsClient = null;
let snsClient = null;
let iamClient = null;
let kmsClient = null;
let secretsClient = null;
let ssmClient = null;
let cloudfrontClient = null;
let route53Client = null;
let acmClient = null;
let eventbridgeClient = null;

// Crawl state map: crawlId -> state object
const crawlState = new Map();
let latestCrawlId = null;

function init(clients) {
  ec2Client = clients.ec2;
  ecsClient = clients.ecs;
  lambdaClient = clients.lambda;
  elbv2Client = clients.elbv2;
  rdsClient = clients.rds;
  s3Client = clients.s3;
  dynamoClient = clients.dynamodb;
  opensearchClient = clients.opensearch;
  elasticacheClient = clients.elasticache;
  efsClient = clients.efs;
  sqsClient = clients.sqs;
  snsClient = clients.sns;
  iamClient = clients.iam;
  kmsClient = clients.kms;
  secretsClient = clients.secrets;
  ssmClient = clients.ssm;
  cloudfrontClient = clients.cloudfront;
  route53Client = clients.route53;
  acmClient = clients.acm;
  eventbridgeClient = clients.eventbridge;
}

function getCrawlStatus(crawlId) {
  if (!crawlId) return { error: "crawl_id required" };
  const state = crawlState.get(crawlId);
  if (!state) return { error: "not found", crawl_id: crawlId };
  return state;
}

function getLatestCrawlStatus() {
  if (!latestCrawlId) return { error: "no crawls have been run yet" };
  return getCrawlStatus(latestCrawlId);
}

// ── Upsert helpers ────────────────────────────────────────────────────────────

function upsertNode(graph, id, attrs) {
  if (graph.hasNode(id)) {
    graph.mergeNodeAttributes(id, attrs);
  } else {
    graph.addNode(id, attrs);
  }
}

function upsertEdge(graph, source, target, type, attrs) {
  // Use type as edge key for deterministic edge identity
  const edgeKey = source + "|" + type + "|" + target;
  if (graph.hasEdge(edgeKey)) {
    graph.mergeEdgeAttributes(edgeKey, attrs || {});
  } else {
    if (graph.hasNode(source) && graph.hasNode(target)) {
      graph.addEdgeWithKey(edgeKey, source, target, Object.assign({ type }, attrs || {}));
    }
  }
}

// ── Phase 1A — Networking Primitives ─────────────────────────────────────────

async function phase1A(graph, region, accountId, state) {
  state.phases["1A"] = "running";
  const errors = state.errors;
  const crawledAt = new Date().toISOString();

  // 1. VPCs
  try {
    const resp = await ec2Client.send(new DescribeVpcsCommand({}));
    for (const vpc of (resp.Vpcs || [])) {
      const arn = `arn:aws:ec2:${region}:${accountId}:vpc/${vpc.VpcId}`;
      upsertNode(graph, arn, {
        label: "Vpc",
        id: vpc.VpcId,
        cidr: vpc.CidrBlock,
        isDefault: vpc.IsDefault,
        state: vpc.State,
        region,
        crawledAt,
      });
    }
    console.log("[crawler:1A] VPCs:", (resp.Vpcs || []).length);
  } catch (err) {
    errors.push("1A:VPCs: " + err.message);
  }

  // 2. Subnets
  try {
    let nextToken;
    do {
      const resp = await ec2Client.send(new DescribeSubnetsCommand({ NextToken: nextToken }));
      for (const subnet of (resp.Subnets || [])) {
        const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${subnet.SubnetId}`;
        const vpcArn = `arn:aws:ec2:${region}:${accountId}:vpc/${subnet.VpcId}`;
        upsertNode(graph, subnetArn, {
          label: "Subnet",
          id: subnet.SubnetId,
          cidr: subnet.CidrBlock,
          az: subnet.AvailabilityZone,
          mapPublicIpOnLaunch: subnet.MapPublicIpOnLaunch,
          availableIpCount: subnet.AvailableIpAddressCount,
          region,
          crawledAt,
        });
        upsertEdge(graph, vpcArn, subnetArn, "CONTAINS");
      }
      nextToken = resp.NextToken;
    } while (nextToken);
    console.log("[crawler:1A] Subnets done");
  } catch (err) {
    errors.push("1A:Subnets: " + err.message);
  }

  // 3. Internet Gateways
  try {
    const resp = await ec2Client.send(new DescribeInternetGatewaysCommand({}));
    for (const igw of (resp.InternetGateways || [])) {
      const igwArn = `arn:aws:ec2:${region}:${accountId}:internet-gateway/${igw.InternetGatewayId}`;
      upsertNode(graph, igwArn, {
        label: "InternetGateway",
        id: igw.InternetGatewayId,
        region,
        crawledAt,
      });
      for (const att of (igw.Attachments || [])) {
        if (att.VpcId) {
          const vpcArn = `arn:aws:ec2:${region}:${accountId}:vpc/${att.VpcId}`;
          upsertEdge(graph, vpcArn, igwArn, "CONTAINS");
        }
      }
    }
    console.log("[crawler:1A] IGWs done");
  } catch (err) {
    errors.push("1A:IGWs: " + err.message);
  }

  // 4. NAT Gateways
  try {
    const resp = await ec2Client.send(new DescribeNatGatewaysCommand({
      Filter: [{ Name: "state", Values: ["available"] }],
    }));
    for (const ngw of (resp.NatGateways || [])) {
      const ngwArn = `arn:aws:ec2:${region}:${accountId}:natgateway/${ngw.NatGatewayId}`;
      const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${ngw.SubnetId}`;
      upsertNode(graph, ngwArn, {
        label: "NatGateway",
        id: ngw.NatGatewayId,
        state: ngw.State,
        connectivityType: ngw.ConnectivityType,
        region,
        crawledAt,
      });
      upsertEdge(graph, subnetArn, ngwArn, "CONTAINS");
    }
    console.log("[crawler:1A] NAT Gateways done");
  } catch (err) {
    errors.push("1A:NatGateways: " + err.message);
  }

  // 5. Route Tables
  try {
    const resp = await ec2Client.send(new DescribeRouteTablesCommand({}));
    for (const rt of (resp.RouteTables || [])) {
      const rtArn = `arn:aws:ec2:${region}:${accountId}:route-table/${rt.RouteTableId}`;
      const vpcArn = `arn:aws:ec2:${region}:${accountId}:vpc/${rt.VpcId}`;
      upsertNode(graph, rtArn, {
        label: "RouteTable",
        id: rt.RouteTableId,
        routeCount: (rt.Routes || []).length,
        region,
        crawledAt,
      });
      upsertEdge(graph, vpcArn, rtArn, "CONTAINS");
      for (const assoc of (rt.Associations || [])) {
        if (assoc.SubnetId) {
          const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${assoc.SubnetId}`;
          upsertEdge(graph, subnetArn, rtArn, "ASSOCIATED_WITH");
        }
      }
    }
    console.log("[crawler:1A] Route Tables done");
  } catch (err) {
    errors.push("1A:RouteTables: " + err.message);
  }

  // 6. Security Groups
  try {
    let nextToken;
    do {
      const resp = await ec2Client.send(new DescribeSecurityGroupsCommand({ NextToken: nextToken }));
      for (const sg of (resp.SecurityGroups || [])) {
        const sgArn = `arn:aws:ec2:${region}:${accountId}:security-group/${sg.GroupId}`;
        const vpcArn = `arn:aws:ec2:${region}:${accountId}:vpc/${sg.VpcId}`;
        upsertNode(graph, sgArn, {
          label: "SecurityGroup",
          id: sg.GroupId,
          name: sg.GroupName,
          description: sg.Description,
          ingressCount: (sg.IpPermissions || []).length,
          egressCount: (sg.IpPermissionsEgress || []).length,
          region,
          crawledAt,
        });
        if (sg.VpcId) {
          upsertEdge(graph, vpcArn, sgArn, "CONTAINS");
        }
      }
      nextToken = resp.NextToken;
    } while (nextToken);
    console.log("[crawler:1A] Security Groups done");
  } catch (err) {
    errors.push("1A:SecurityGroups: " + err.message);
  }

  // 7. VPC Endpoints
  try {
    let nextToken;
    do {
      const resp = await ec2Client.send(new DescribeVpcEndpointsCommand({ NextToken: nextToken }));
      for (const ep of (resp.VpcEndpoints || [])) {
        const epArn = `arn:aws:ec2:${region}:${accountId}:vpc-endpoint/${ep.VpcEndpointId}`;
        const vpcArn = `arn:aws:ec2:${region}:${accountId}:vpc/${ep.VpcId}`;
        upsertNode(graph, epArn, {
          label: "VpcEndpoint",
          id: ep.VpcEndpointId,
          serviceName: ep.ServiceName,
          type: ep.VpcEndpointType,
          state: ep.State,
          region,
          crawledAt,
        });
        upsertEdge(graph, vpcArn, epArn, "CONTAINS");
      }
      nextToken = resp.NextToken;
    } while (nextToken);
    console.log("[crawler:1A] VPC Endpoints done");
  } catch (err) {
    errors.push("1A:VpcEndpoints: " + err.message);
  }

  state.phases["1A"] = "complete";
}

// ── Phase 1B — ENIs ───────────────────────────────────────────────────────────

async function phase1B(graph, region, accountId, state) {
  state.phases["1B"] = "running";
  const errors = state.errors;
  const crawledAt = new Date().toISOString();

  try {
    let nextToken;
    do {
      const resp = await ec2Client.send(new DescribeNetworkInterfacesCommand({ NextToken: nextToken }));
      for (const eni of (resp.NetworkInterfaces || [])) {
        const eniArn = `arn:aws:ec2:${region}:${accountId}:network-interface/${eni.NetworkInterfaceId}`;
        const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${eni.SubnetId}`;
        upsertNode(graph, eniArn, {
          label: "Eni",
          id: eni.NetworkInterfaceId,
          description: eni.Description,
          interfaceType: eni.InterfaceType,
          status: eni.Status,
          privateIp: eni.PrivateIpAddress,
          attachmentInstanceId: eni.Attachment ? eni.Attachment.InstanceId : null,
          attachmentType: eni.Attachment ? eni.Attachment.InstanceOwnerId : null,
          region,
          crawledAt,
        });
        if (eni.SubnetId) {
          upsertEdge(graph, subnetArn, eniArn, "CONTAINS");
        }
        for (const group of (eni.Groups || [])) {
          const sgArn = `arn:aws:ec2:${region}:${accountId}:security-group/${group.GroupId}`;
          upsertEdge(graph, eniArn, sgArn, "HAS_SG");
        }
      }
      nextToken = resp.NextToken;
    } while (nextToken);
    console.log("[crawler:1B] ENIs done");
  } catch (err) {
    errors.push("1B:ENIs: " + err.message);
  }

  state.phases["1B"] = "complete";
}

// ── Phase 1C — Compute Resources ─────────────────────────────────────────────

async function phase1C(graph, region, accountId, state) {
  state.phases["1C"] = "running";
  const errors = state.errors;
  const crawledAt = new Date().toISOString();

  // ECS clusters
  try {
    const listResp = await ecsClient.send(new ListClustersCommand({}));
    const clusterArns = listResp.clusterArns || [];
    if (clusterArns.length > 0) {
      const descResp = await ecsClient.send(new DescribeClustersCommand({ clusters: clusterArns }));
      for (const cluster of (descResp.clusters || [])) {
        upsertNode(graph, cluster.clusterArn, {
          label: "EcsCluster",
          id: cluster.clusterName,
          name: cluster.clusterName,
          status: cluster.status,
          activeServicesCount: cluster.activeServicesCount,
          runningTasksCount: cluster.runningTasksCount,
          region,
          crawledAt,
        });

        // ECS services per cluster
        try {
          const svcListResp = await ecsClient.send(new ListServicesCommand({ cluster: cluster.clusterArn }));
          const svcArns = svcListResp.serviceArns || [];
          if (svcArns.length > 0) {
            const svcDescResp = await ecsClient.send(new DescribeServicesCommand({
              cluster: cluster.clusterArn,
              services: svcArns,
            }));
            for (const svc of (svcDescResp.services || [])) {
              // Capture subnets from networkConfiguration for Phase 4 edge resolution
              const subnets = [];
              if (svc.networkConfiguration &&
                  svc.networkConfiguration.awsvpcConfiguration &&
                  svc.networkConfiguration.awsvpcConfiguration.subnets) {
                subnets.push(...svc.networkConfiguration.awsvpcConfiguration.subnets);
              }
              // Capture target group ARNs for Phase 4 edge resolution
              const targetGroupArns = (svc.loadBalancers || [])
                .map((lb) => lb.targetGroupArn)
                .filter(Boolean);
              upsertNode(graph, svc.serviceArn, {
                label: "EcsService",
                id: svc.serviceName,
                name: svc.serviceName,
                status: svc.status,
                desiredCount: svc.desiredCount,
                runningCount: svc.runningCount,
                taskDefinition: svc.taskDefinition,
                subnets,
                targetGroupArns,
                region,
                crawledAt,
              });
              upsertEdge(graph, cluster.clusterArn, svc.serviceArn, "CONTAINS");
            }
          }
        } catch (svcErr) {
          errors.push("1C:ECSServices[" + cluster.clusterName + "]: " + svcErr.message);
        }
      }
    }
    console.log("[crawler:1C] ECS done — clusters:", clusterArns.length);
  } catch (err) {
    errors.push("1C:ECSClusters: " + err.message);
  }

  // Lambda functions — capture role ARN for Phase 4
  try {
    let marker;
    do {
      const resp = await lambdaClient.send(new ListFunctionsCommand({ Marker: marker }));
      for (const fn of (resp.Functions || [])) {
        const fnArn = fn.FunctionArn;
        upsertNode(graph, fnArn, {
          label: "LambdaFunction",
          id: fn.FunctionName,
          name: fn.FunctionName,
          runtime: fn.Runtime,
          role: fn.Role,
          region,
          crawledAt,
        });
        // Link to subnets/SGs if VPC-attached
        if (fn.VpcConfig && fn.VpcConfig.SubnetIds) {
          for (const subnetId of fn.VpcConfig.SubnetIds) {
            const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${subnetId}`;
            upsertEdge(graph, fnArn, subnetArn, "IN_SUBNET");
          }
          for (const sgId of (fn.VpcConfig.SecurityGroupIds || [])) {
            const sgArn = `arn:aws:ec2:${region}:${accountId}:security-group/${sgId}`;
            upsertEdge(graph, fnArn, sgArn, "HAS_SG");
          }
        }
      }
      marker = resp.NextMarker;
    } while (marker);
    console.log("[crawler:1C] Lambda done");
  } catch (err) {
    errors.push("1C:Lambda: " + err.message);
  }

  // ALBs
  try {
    let marker;
    do {
      const resp = await elbv2Client.send(new DescribeLoadBalancersCommand({ Marker: marker }));
      for (const lb of (resp.LoadBalancers || [])) {
        upsertNode(graph, lb.LoadBalancerArn, {
          label: "Alb",
          id: lb.LoadBalancerName,
          name: lb.LoadBalancerName,
          type: lb.Type,
          scheme: lb.Scheme,
          state: lb.State ? lb.State.Code : null,
          dnsName: lb.DNSName,
          region,
          crawledAt,
        });
        if (lb.VpcId) {
          const vpcArn = `arn:aws:ec2:${region}:${accountId}:vpc/${lb.VpcId}`;
          upsertEdge(graph, vpcArn, lb.LoadBalancerArn, "CONTAINS");
        }

        // Target groups
        try {
          const tgResp = await elbv2Client.send(new DescribeTargetGroupsCommand({
            LoadBalancerArn: lb.LoadBalancerArn,
          }));
          for (const tg of (tgResp.TargetGroups || [])) {
            upsertNode(graph, tg.TargetGroupArn, {
              label: "TargetGroup",
              id: tg.TargetGroupName,
              name: tg.TargetGroupName,
              protocol: tg.Protocol,
              port: tg.Port,
              targetType: tg.TargetType,
              region,
              crawledAt,
            });
            upsertEdge(graph, lb.LoadBalancerArn, tg.TargetGroupArn, "TARGETS");
          }
        } catch (tgErr) {
          errors.push("1C:TargetGroups[" + lb.LoadBalancerName + "]: " + tgErr.message);
        }

        // Listeners
        try {
          const listResp = await elbv2Client.send(new DescribeListenersCommand({
            LoadBalancerArn: lb.LoadBalancerArn,
          }));
          for (const listener of (listResp.Listeners || [])) {
            upsertNode(graph, listener.ListenerArn, {
              label: "Listener",
              id: listener.ListenerArn,
              port: listener.Port,
              protocol: listener.Protocol,
              region,
              crawledAt,
            });
            upsertEdge(graph, lb.LoadBalancerArn, listener.ListenerArn, "CONTAINS");
          }
        } catch (listErr) {
          errors.push("1C:Listeners[" + lb.LoadBalancerName + "]: " + listErr.message);
        }
      }
      marker = resp.NextMarker;
    } while (marker);
    console.log("[crawler:1C] ALBs done");
  } catch (err) {
    errors.push("1C:ALBs: " + err.message);
  }

  state.phases["1C"] = "complete";
}

// ── Phase 2 — Data Resources ──────────────────────────────────────────────────
// Condition #4, #10: top-level try/catch, sets state.phases["2"] = "error" on failure

async function phase2(graph, region, accountId, state) {
  state.phases["2"] = "running";
  const errors = state.errors;
  const crawledAt = new Date().toISOString();

  try {
    // RDS Instances
    try {
      let marker;
      do {
        const resp = await rdsClient.send(new DescribeDBInstancesCommand({ Marker: marker }));
        for (const db of (resp.DBInstances || [])) {
          const dbArn = db.DBInstanceArn;
          upsertNode(graph, dbArn, {
            label: "RdsInstance",
            id: db.DBInstanceIdentifier,
            name: db.DBInstanceIdentifier,
            instanceClass: db.DBInstanceClass,
            engine: db.Engine,
            engineVersion: db.EngineVersion,
            status: db.DBInstanceStatus,
            multiAZ: db.MultiAZ,
            kmsKeyId: db.KmsKeyId || null,
            region,
            crawledAt,
          });
          // Subnet edges
          if (db.DBSubnetGroup && db.DBSubnetGroup.Subnets) {
            for (const subnet of db.DBSubnetGroup.Subnets) {
              const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${subnet.SubnetIdentifier}`;
              upsertEdge(graph, dbArn, subnetArn, "IN_SUBNET");
            }
          }
          // SG edges
          for (const vsg of (db.VpcSecurityGroups || [])) {
            const sgArn = `arn:aws:ec2:${region}:${accountId}:security-group/${vsg.VpcSecurityGroupId}`;
            upsertEdge(graph, dbArn, sgArn, "HAS_SG");
          }
        }
        marker = resp.Marker;
      } while (marker);
      console.log("[crawler:2] RDS Instances done");
    } catch (err) {
      errors.push("2:RDSInstances: " + err.message);
    }

    // RDS Clusters
    try {
      let marker;
      do {
        const resp = await rdsClient.send(new DescribeDBClustersCommand({ Marker: marker }));
        for (const cluster of (resp.DBClusters || [])) {
          const clusterArn = cluster.DBClusterArn;
          upsertNode(graph, clusterArn, {
            label: "RdsCluster",
            id: cluster.DBClusterIdentifier,
            name: cluster.DBClusterIdentifier,
            engine: cluster.Engine,
            engineVersion: cluster.EngineVersion,
            status: cluster.Status,
            multiAZ: cluster.MultiAZ,
            kmsKeyId: cluster.KmsKeyId || null,
            region,
            crawledAt,
          });
          // Link cluster to its instances
          for (const member of (cluster.DBClusterMembers || [])) {
            const memberArn = `arn:aws:rds:${region}:${accountId}:db:${member.DBInstanceIdentifier}`;
            upsertEdge(graph, clusterArn, memberArn, "CONTAINS");
          }
        }
        marker = resp.Marker;
      } while (marker);
      console.log("[crawler:2] RDS Clusters done");
    } catch (err) {
      errors.push("2:RDSClusters: " + err.message);
    }

    // S3 Buckets (filter to current region)
    try {
      const resp = await s3Client.send(new ListBucketsCommand({}));
      for (const bucket of (resp.Buckets || [])) {
        try {
          const locResp = await s3Client.send(new GetBucketLocationCommand({ Bucket: bucket.Name }));
          // AWS returns null for us-east-1, "EU" for eu-west-1 in legacy
          const bucketRegion = locResp.LocationConstraint || "us-east-1";
          if (bucketRegion !== region && !(region === "us-east-1" && !locResp.LocationConstraint)) {
            continue;
          }
          const bucketArn = `arn:aws:s3:::${bucket.Name}`;
          upsertNode(graph, bucketArn, {
            label: "S3Bucket",
            id: bucket.Name,
            name: bucket.Name,
            creationDate: bucket.CreationDate ? bucket.CreationDate.toISOString() : null,
            region,
            crawledAt,
          });
        } catch (locErr) {
          // Skip buckets we can't access location for
          errors.push("2:S3Location[" + bucket.Name + "]: " + locErr.message);
        }
      }
      console.log("[crawler:2] S3 Buckets done");
    } catch (err) {
      errors.push("2:S3Buckets: " + err.message);
    }

    // OpenSearch Domains
    try {
      const listResp = await opensearchClient.send(new ListDomainNamesCommand({}));
      const domainNames = (listResp.DomainNames || []).map((d) => d.DomainName);
      if (domainNames.length > 0) {
        const descResp = await opensearchClient.send(new DescribeDomainsCommand({ DomainNames: domainNames }));
        for (const domain of (descResp.DomainStatusList || [])) {
          // Use legacy es ARN prefix (not opensearch)
          const domainArn = `arn:aws:es:${region}:${accountId}:domain/${domain.DomainName}`;
          upsertNode(graph, domainArn, {
            label: "OpenSearchDomain",
            id: domain.DomainName,
            name: domain.DomainName,
            engineVersion: domain.EngineVersion || null,
            endpoint: domain.Endpoint || null,
            region,
            crawledAt,
          });
          // VPC edges
          if (domain.VPCOptions) {
            for (const subnetId of (domain.VPCOptions.SubnetIds || [])) {
              const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${subnetId}`;
              upsertEdge(graph, domainArn, subnetArn, "IN_SUBNET");
            }
            for (const sgId of (domain.VPCOptions.SecurityGroupIds || [])) {
              const sgArn = `arn:aws:ec2:${region}:${accountId}:security-group/${sgId}`;
              upsertEdge(graph, domainArn, sgArn, "HAS_SG");
            }
          }
        }
      }
      console.log("[crawler:2] OpenSearch Domains done");
    } catch (err) {
      errors.push("2:OpenSearch: " + err.message);
    }

    // EFS Filesystems
    try {
      let marker;
      do {
        const resp = await efsClient.send(new DescribeFileSystemsCommand({ Marker: marker }));
        for (const fs of (resp.FileSystems || [])) {
          const efsArn = fs.FileSystemArn;
          upsertNode(graph, efsArn, {
            label: "EfsFilesystem",
            id: fs.FileSystemId,
            name: fs.Name || fs.FileSystemId,
            sizeBytes: fs.SizeInBytes ? fs.SizeInBytes.Value : 0,
            lifeCycleState: fs.LifeCycleState,
            kmsKeyId: fs.KmsKeyId || null,
            region,
            crawledAt,
          });
          // Mount target subnet edges
          try {
            const mtResp = await efsClient.send(new DescribeMountTargetsCommand({
              FileSystemId: fs.FileSystemId,
            }));
            for (const mt of (mtResp.MountTargets || [])) {
              const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${mt.SubnetId}`;
              upsertEdge(graph, efsArn, subnetArn, "IN_SUBNET");
            }
          } catch (mtErr) {
            errors.push("2:EFSMountTargets[" + fs.FileSystemId + "]: " + mtErr.message);
          }
        }
        marker = resp.NextMarker;
      } while (marker);
      console.log("[crawler:2] EFS Filesystems done");
    } catch (err) {
      errors.push("2:EFS: " + err.message);
    }

    // SQS Queues
    try {
      let nextToken;
      do {
        const resp = await sqsClient.send(new ListQueuesCommand({ NextToken: nextToken }));
        for (const url of (resp.QueueUrls || [])) {
          try {
            const attrResp = await sqsClient.send(new GetQueueAttributesCommand({
              QueueUrl: url,
              AttributeNames: ["QueueArn", "ApproximateNumberOfMessages"],
            }));
            const queueArn = attrResp.Attributes && attrResp.Attributes.QueueArn;
            if (queueArn) {
              const queueName = queueArn.split(":").pop();
              upsertNode(graph, queueArn, {
                label: "SqsQueue",
                id: queueName,
                name: queueName,
                url,
                approximateMessages: attrResp.Attributes.ApproximateNumberOfMessages || "0",
                region,
                crawledAt,
              });
            }
          } catch (attrErr) {
            errors.push("2:SQSAttrs[" + url + "]: " + attrErr.message);
          }
        }
        nextToken = resp.NextToken;
      } while (nextToken);
      console.log("[crawler:2] SQS Queues done");
    } catch (err) {
      errors.push("2:SQS: " + err.message);
    }

    // SNS Topics
    try {
      let nextToken;
      do {
        const resp = await snsClient.send(new ListTopicsCommand({ NextToken: nextToken }));
        for (const topic of (resp.Topics || [])) {
          const topicArn = topic.TopicArn;
          const topicName = topicArn.split(":").pop();
          upsertNode(graph, topicArn, {
            label: "SnsTopic",
            id: topicName,
            name: topicName,
            region,
            crawledAt,
          });
        }
        nextToken = resp.NextToken;
      } while (nextToken);
      console.log("[crawler:2] SNS Topics done");
    } catch (err) {
      errors.push("2:SNS: " + err.message);
    }

    // DynamoDB Tables
    try {
      let lastEvaluatedTableName;
      do {
        const resp = await dynamoClient.send(new ListTablesCommand({
          ExclusiveStartTableName: lastEvaluatedTableName,
        }));
        for (const tableName of (resp.TableNames || [])) {
          try {
            const descResp = await dynamoClient.send(new DescribeTableCommand({ TableName: tableName }));
            const table = descResp.Table;
            if (table) {
              upsertNode(graph, table.TableArn, {
                label: "DynamoDbTable",
                id: table.TableName,
                name: table.TableName,
                status: table.TableStatus,
                itemCount: table.ItemCount || 0,
                region,
                crawledAt,
              });
            }
          } catch (descErr) {
            errors.push("2:DynamoDescribe[" + tableName + "]: " + descErr.message);
          }
        }
        lastEvaluatedTableName = resp.LastEvaluatedTableName;
      } while (lastEvaluatedTableName);
      console.log("[crawler:2] DynamoDB Tables done");
    } catch (err) {
      errors.push("2:DynamoDB: " + err.message);
    }

    // ElastiCache Clusters
    try {
      let marker;
      do {
        const resp = await elasticacheClient.send(new DescribeCacheClustersCommand({ Marker: marker }));
        for (const cluster of (resp.CacheClusters || [])) {
          const clusterArn = `arn:aws:elasticache:${region}:${accountId}:cluster:${cluster.CacheClusterId}`;
          upsertNode(graph, clusterArn, {
            label: "ElastiCacheCluster",
            id: cluster.CacheClusterId,
            name: cluster.CacheClusterId,
            engine: cluster.Engine,
            engineVersion: cluster.EngineVersion,
            status: cluster.CacheClusterStatus,
            nodeType: cluster.CacheNodeType,
            region,
            crawledAt,
          });
          // SG edges
          for (const sg of (cluster.SecurityGroups || [])) {
            const sgArn = `arn:aws:ec2:${region}:${accountId}:security-group/${sg.SecurityGroupId}`;
            upsertEdge(graph, clusterArn, sgArn, "HAS_SG");
          }
          // Subnet edges via subnet group
          if (cluster.CacheSubnetGroupName) {
            try {
              const sgResp = await elasticacheClient.send(new DescribeCacheSubnetGroupsCommand({
                CacheSubnetGroupName: cluster.CacheSubnetGroupName,
              }));
              for (const subnetGroup of (sgResp.CacheSubnetGroups || [])) {
                for (const subnet of (subnetGroup.Subnets || [])) {
                  const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${subnet.SubnetIdentifier}`;
                  upsertEdge(graph, clusterArn, subnetArn, "IN_SUBNET");
                }
              }
            } catch (snErr) {
              errors.push("2:ElastiCacheSubnets[" + cluster.CacheClusterId + "]: " + snErr.message);
            }
          }
        }
        marker = resp.Marker;
      } while (marker);
      console.log("[crawler:2] ElastiCache Clusters done");
    } catch (err) {
      errors.push("2:ElastiCache: " + err.message);
    }

    // EventBridge Buses
    try {
      let nextToken;
      do {
        const resp = await eventbridgeClient.send(new ListEventBusesCommand({ NextToken: nextToken }));
        for (const bus of (resp.EventBuses || [])) {
          upsertNode(graph, bus.Arn, {
            label: "EventBus",
            id: bus.Name,
            name: bus.Name,
            region,
            crawledAt,
          });
        }
        nextToken = resp.NextToken;
      } while (nextToken);
      console.log("[crawler:2] EventBridge Buses done");
    } catch (err) {
      errors.push("2:EventBridge: " + err.message);
    }

    state.phases["2"] = "complete";
  } catch (err) {
    state.phases["2"] = "error";
    errors.push("2:fatal: " + err.message);
    console.error("[crawler:2] Phase 2 fatal error:", err.message);
  }
}

// ── Phase 3 — Identity + Distribution ─────────────────────────────────────────
// Condition #4, #10: top-level try/catch, sets state.phases["3"] = "error" on failure
// Condition #5: wildcard_iam removed (no policy document access without iam:GetPolicyVersion)
// Condition #7: SSM GetParametersByPath uses WithDecryption: false

async function phase3(graph, region, accountId, state) {
  state.phases["3"] = "running";
  const errors = state.errors;
  const crawledAt = new Date().toISOString();

  try {
    // IAM Roles (global)
    try {
      let marker;
      do {
        const resp = await iamClient.send(new ListRolesCommand({ Marker: marker }));
        for (const role of (resp.Roles || [])) {
          upsertNode(graph, role.Arn, {
            label: "IamRole",
            id: role.RoleName,
            name: role.RoleName,
            path: role.Path,
            region: "global",
            crawledAt,
          });
          // Discover attached policies
          try {
            const polResp = await iamClient.send(new ListAttachedRolePoliciesCommand({
              RoleName: role.RoleName,
            }));
            for (const policy of (polResp.AttachedPolicies || [])) {
              upsertNode(graph, policy.PolicyArn, {
                label: "IamPolicy",
                id: policy.PolicyName,
                name: policy.PolicyName,
                region: "global",
                crawledAt,
              });
              upsertEdge(graph, role.Arn, policy.PolicyArn, "USES_POLICY");
            }
          } catch (polErr) {
            errors.push("3:IAMPolicies[" + role.RoleName + "]: " + polErr.message);
          }
        }
        marker = resp.Marker;
      } while (marker);
      console.log("[crawler:3] IAM Roles done");
    } catch (err) {
      errors.push("3:IAMRoles: " + err.message);
    }

    // KMS Keys (customer managed, enabled)
    try {
      let nextMarker;
      do {
        const resp = await kmsClient.send(new ListKeysCommand({ Marker: nextMarker }));
        for (const key of (resp.Keys || [])) {
          try {
            const descResp = await kmsClient.send(new DescribeKeyCommand({ KeyId: key.KeyId }));
            const meta = descResp.KeyMetadata;
            if (meta && meta.KeyState === "Enabled" && meta.KeyManager === "CUSTOMER") {
              upsertNode(graph, meta.Arn, {
                label: "KmsKey",
                id: meta.KeyId,
                name: meta.Description || meta.KeyId,
                keyState: meta.KeyState,
                keyManager: meta.KeyManager,
                keyUsage: meta.KeyUsage,
                region,
                crawledAt,
              });
            }
          } catch (descErr) {
            errors.push("3:KMSDescribe[" + key.KeyId + "]: " + descErr.message);
          }
        }
        nextMarker = resp.NextMarker;
      } while (nextMarker);
      console.log("[crawler:3] KMS Keys done");
    } catch (err) {
      errors.push("3:KMS: " + err.message);
    }

    // Secrets Manager
    try {
      let nextToken;
      do {
        const resp = await secretsClient.send(new ListSecretsCommand({ NextToken: nextToken }));
        for (const secret of (resp.SecretList || [])) {
          upsertNode(graph, secret.ARN, {
            label: "SecretsManagerSecret",
            id: secret.Name,
            name: secret.Name,
            description: secret.Description || null,
            region,
            crawledAt,
          });
        }
        nextToken = resp.NextToken;
      } while (nextToken);
      console.log("[crawler:3] Secrets Manager done");
    } catch (err) {
      errors.push("3:SecretsManager: " + err.message);
    }

    // SSM Parameters — Condition #7: WithDecryption: false. Condition #8: scoped IAM resource.
    // Limit to first 200 for safety (Phase 2 acceptance)
    try {
      let nextToken;
      let count = 0;
      const maxParams = 200;
      do {
        const resp = await ssmClient.send(new GetParametersByPathCommand({
          Path: "/",
          Recursive: true,
          WithDecryption: false, // Condition #7: NEVER read SecureString values
          NextToken: nextToken,
        }));
        for (const param of (resp.Parameters || [])) {
          if (count >= maxParams) break;
          const paramArn = `arn:aws:ssm:${region}:${accountId}:parameter${param.Name}`;
          upsertNode(graph, paramArn, {
            label: "SsmParameter",
            id: param.Name,
            name: param.Name,
            type: param.Type,
            region,
            crawledAt,
          });
          count++;
        }
        nextToken = count < maxParams ? resp.NextToken : null;
      } while (nextToken);
      console.log("[crawler:3] SSM Parameters done — count:", count);
    } catch (err) {
      errors.push("3:SSM: " + err.message);
    }

    // CloudFront Distributions (always us-east-1)
    try {
      let marker;
      do {
        const resp = await cloudfrontClient.send(new ListDistributionsCommand({ Marker: marker }));
        const distList = resp.DistributionList;
        for (const dist of ((distList && distList.Items) || [])) {
          upsertNode(graph, dist.ARN, {
            label: "CloudFrontDistribution",
            id: dist.Id,
            name: dist.DomainName,
            domainName: dist.DomainName,
            status: dist.Status,
            enabled: dist.Enabled,
            region: "global",
            crawledAt,
          });
          // ORIGIN_IS edges to ALBs/S3
          for (const origin of ((dist.Origins && dist.Origins.Items) || [])) {
            const domainName = origin.DomainName || "";
            // Match against known ALBs by dnsName
            let matched = false;
            graph.forEachNode((nodeId, attrs) => {
              if (!matched && attrs.label === "Alb" && attrs.dnsName && domainName.includes(attrs.dnsName)) {
                upsertEdge(graph, dist.ARN, nodeId, "ORIGIN_IS");
                matched = true;
              }
            });
            // Match S3 buckets
            if (!matched && domainName.includes(".s3.")) {
              const bucketName = domainName.split(".s3.")[0];
              const s3Arn = `arn:aws:s3:::${bucketName}`;
              if (graph.hasNode(s3Arn)) {
                upsertEdge(graph, dist.ARN, s3Arn, "ORIGIN_IS");
              }
            }
          }
        }
        marker = distList && distList.NextMarker ? distList.NextMarker : null;
      } while (marker);
      console.log("[crawler:3] CloudFront done");
    } catch (err) {
      errors.push("3:CloudFront: " + err.message);
    }

    // Route53 Hosted Zones (global)
    try {
      let marker;
      do {
        const resp = await route53Client.send(new ListHostedZonesCommand({ Marker: marker }));
        for (const zone of (resp.HostedZones || [])) {
          const zoneId = zone.Id.replace("/hostedzone/", "");
          const zoneArn = `arn:aws:route53:::hostedzone/${zoneId}`;
          upsertNode(graph, zoneArn, {
            label: "Route53HostedZone",
            id: zoneId,
            name: zone.Name,
            privateZone: zone.Config ? zone.Config.PrivateZone : false,
            recordCount: zone.ResourceRecordSetCount || 0,
            region: "global",
            crawledAt,
          });
          // Route53 Records — Condition #6: cap at 100 per zone
          try {
            const recordsResp = await route53Client.send(new ListResourceRecordSetsCommand({
              HostedZoneId: zoneId,
              MaxItems: "100",
            }));
            for (const record of (recordsResp.ResourceRecordSets || [])) {
              const recordId = `${zoneArn}/record/${record.Name}/${record.Type}`;
              const aliasTarget = record.AliasTarget ? record.AliasTarget.DNSName : null;
              upsertNode(graph, recordId, {
                label: "Route53Record",
                id: recordId,
                name: record.Name,
                type: record.Type,
                ttl: record.TTL || null,
                aliasTarget: aliasTarget ? aliasTarget.replace(/\.$/, "") : null,
                region: "global",
                crawledAt,
              });
              upsertEdge(graph, zoneArn, recordId, "CONTAINS");
            }
          } catch (recErr) {
            errors.push("3:Route53Records[" + zoneId + "]: " + recErr.message);
          }
        }
        marker = resp.NextMarker;
      } while (marker);
      console.log("[crawler:3] Route53 done");
    } catch (err) {
      errors.push("3:Route53: " + err.message);
    }

    // ACM Certificates
    try {
      let nextToken;
      do {
        const resp = await acmClient.send(new ListCertificatesCommand({
          CertificateStatuses: ["ISSUED"],
          NextToken: nextToken,
        }));
        for (const cert of (resp.CertificateSummaryList || [])) {
          upsertNode(graph, cert.CertificateArn, {
            label: "AcmCertificate",
            id: cert.CertificateArn,
            name: cert.DomainName || cert.CertificateArn,
            domainName: cert.DomainName || null,
            status: cert.Status || "ISSUED",
            region,
            crawledAt,
          });
        }
        nextToken = resp.NextToken;
      } while (nextToken);
      console.log("[crawler:3] ACM Certificates done");
    } catch (err) {
      errors.push("3:ACM: " + err.message);
    }

    state.phases["3"] = "complete";
  } catch (err) {
    state.phases["3"] = "error";
    errors.push("3:fatal: " + err.message);
    console.error("[crawler:3] Phase 3 fatal error:", err.message);
  }
}

// ── Phase 4 — Edge Resolution ─────────────────────────────────────────────────
// Condition #4, #10: top-level try/catch, sets state.phases["4"] = "error" on failure
// Condition #9: No VPC endpoint check — GraphMem in public subnets, all AWS APIs reachable

async function phase4(graph, region, accountId, state) {
  state.phases["4"] = "running";
  const errors = state.errors;

  try {
    // ECS service → IAM role + EFS mounts
    const taskDefCache = new Map();

    graph.forEachNode((nodeId, attrs) => {
      if (attrs.label !== "EcsService") return;
      if (!attrs.taskDefinition) return;
      // Queue task definitions for lookup
      taskDefCache.set(attrs.taskDefinition, null);
    });

    // Fetch all task definitions in parallel batches
    const taskDefArns = Array.from(taskDefCache.keys());
    for (const tdArn of taskDefArns) {
      try {
        const resp = await ecsClient.send(new DescribeTaskDefinitionCommand({ taskDefinition: tdArn }));
        if (resp.taskDefinition) {
          taskDefCache.set(tdArn, resp.taskDefinition);
        }
      } catch (err) {
        errors.push("4:TaskDef[" + tdArn + "]: " + err.message);
      }
    }

    // Process ECS services
    graph.forEachNode((svcId, attrs) => {
      if (attrs.label !== "EcsService") return;
      const td = taskDefCache.get(attrs.taskDefinition);
      if (!td) return;

      // USES_ROLE edges
      if (td.taskRoleArn && graph.hasNode(td.taskRoleArn)) {
        upsertEdge(graph, svcId, td.taskRoleArn, "USES_ROLE");
      }
      if (td.executionRoleArn && graph.hasNode(td.executionRoleArn)) {
        upsertEdge(graph, svcId, td.executionRoleArn, "USES_ROLE");
      }

      // EFS MOUNTS edges
      for (const volume of (td.volumes || [])) {
        if (volume.efsVolumeConfiguration) {
          const efsArn = `arn:aws:elasticfilesystem:${region}:${accountId}:file-system/${volume.efsVolumeConfiguration.fileSystemId}`;
          if (graph.hasNode(efsArn)) {
            upsertEdge(graph, svcId, efsArn, "MOUNTS");
          }
        }
      }
    });

    // ECS service → target groups (REGISTERED_WITH)
    graph.forEachNode((svcId, attrs) => {
      if (attrs.label !== "EcsService") return;
      for (const tgArn of (attrs.targetGroupArns || [])) {
        if (graph.hasNode(tgArn)) {
          upsertEdge(graph, svcId, tgArn, "REGISTERED_WITH");
        }
      }
    });

    // ECS service → subnets (IN_SUBNET)
    graph.forEachNode((svcId, attrs) => {
      if (attrs.label !== "EcsService") return;
      for (const subnetId of (attrs.subnets || [])) {
        const subnetArn = `arn:aws:ec2:${region}:${accountId}:subnet/${subnetId}`;
        upsertEdge(graph, svcId, subnetArn, "IN_SUBNET");
      }
    });

    // Lambda → IAM role
    graph.forEachNode((fnId, attrs) => {
      if (attrs.label !== "LambdaFunction") return;
      if (attrs.role && graph.hasNode(attrs.role)) {
        upsertEdge(graph, fnId, attrs.role, "USES_ROLE");
      }
    });

    // RDS → KMS key (ENCRYPTS_WITH)
    graph.forEachNode((dbId, attrs) => {
      if (attrs.label !== "RdsInstance" && attrs.label !== "RdsCluster") return;
      if (attrs.kmsKeyId && graph.hasNode(attrs.kmsKeyId)) {
        upsertEdge(graph, dbId, attrs.kmsKeyId, "ENCRYPTS_WITH");
      }
    });

    // EFS → KMS key (ENCRYPTS_WITH)
    graph.forEachNode((efsId, attrs) => {
      if (attrs.label !== "EfsFilesystem") return;
      if (attrs.kmsKeyId && graph.hasNode(attrs.kmsKeyId)) {
        upsertEdge(graph, efsId, attrs.kmsKeyId, "ENCRYPTS_WITH");
      }
    });

    // Route53 alias records → CloudFront / ALB (RESOLVES_TO)
    graph.forEachNode((recordId, attrs) => {
      if (attrs.label !== "Route53Record") return;
      if (!attrs.aliasTarget) return;
      const alias = attrs.aliasTarget;
      let matched = false;
      // Match against CloudFront distributions by domainName
      graph.forEachNode((nodeId, nodeAttrs) => {
        if (matched) return;
        if (nodeAttrs.label === "CloudFrontDistribution" && nodeAttrs.domainName && alias.includes(nodeAttrs.domainName)) {
          upsertEdge(graph, recordId, nodeId, "RESOLVES_TO");
          matched = true;
        }
      });
      // Match against ALBs by dnsName
      if (!matched) {
        graph.forEachNode((nodeId, nodeAttrs) => {
          if (matched) return;
          if (nodeAttrs.label === "Alb" && nodeAttrs.dnsName && alias.includes(nodeAttrs.dnsName)) {
            upsertEdge(graph, recordId, nodeId, "RESOLVES_TO");
            matched = true;
          }
        });
      }
    });

    console.log("[crawler:4] Edge resolution done");
    state.phases["4"] = "complete";
  } catch (err) {
    state.phases["4"] = "error";
    errors.push("4:fatal: " + err.message);
    console.error("[crawler:4] Phase 4 fatal error:", err.message);
  }
}

// ── Main crawl entry point ────────────────────────────────────────────────────

async function runCrawl(crawlId, scope) {
  const region = process.env.AWS_REGION || "us-east-1";
  const crawlStartedAt = new Date().toISOString();

  const state = {
    crawlId,
    status: "running",
    startedAt: crawlStartedAt,
    completedAt: null,
    scope: scope || "full",
    phases: {
      "1A": "pending", "1B": "pending", "1C": "pending",
      "2": "pending", "3": "pending", "4": "pending",
    },
    counts: { nodes: 0, edges: 0 },
    errors: [],
  };
  crawlState.set(crawlId, state);
  latestCrawlId = crawlId;

  let accountId = "000000000000";
  try {
    const { STSClient, GetCallerIdentityCommand } = require("@aws-sdk/client-sts");
    const sts = new STSClient({ region });
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    accountId = identity.Account;
  } catch (err) {
    console.warn("[crawler] Could not get account ID from STS:", err.message, "— using placeholder");
  }

  const { graph } = graphStore;

  try {
    console.log("[crawler] Starting crawl " + crawlId + " scope=" + scope);

    // Phase 1: networking (serial: 1A → 1B → 1C)
    await phase1A(graph, region, accountId, state);
    await phase1B(graph, region, accountId, state);
    await phase1C(graph, region, accountId, state);

    // Phase 2 + 3: parallel (data + identity/distribution)
    // Condition #4, #10: Promise.allSettled — one failure does not cancel the other
    if (scope === "full" || scope === "storage" || scope === "identity") {
      const results = await Promise.allSettled([
        scope !== "identity" ? phase2(graph, region, accountId, state) : Promise.resolve(),
        scope !== "storage" ? phase3(graph, region, accountId, state) : Promise.resolve(),
      ]);
      for (const result of results) {
        if (result.status === "rejected") {
          state.errors.push("parallel:fatal: " + result.reason.message);
        }
      }
    }

    // Phase 4: edge resolution (requires all vertices present)
    if (scope === "full") {
      await phase4(graph, region, accountId, state);
    }

    // Post-crawl: stale cleanup, criticality scoring, diff snapshot, persist
    graphStore.markStaleSince(crawlStartedAt);
    graphStore.computeCriticality(graph);
    graphStore.savePrev();

    state.counts.nodes = graph.order;
    state.counts.edges = graph.size;
    state.status = "complete";
    state.completedAt = new Date().toISOString();
    graphStore.setLastCrawledAt(state.completedAt);

    console.log("[crawler] Crawl complete: " + graph.order + " nodes, " + graph.size + " edges");

    // Persist to EFS
    graphStore.save();
  } catch (err) {
    state.status = "error";
    state.errors.push("fatal: " + err.message);
    state.completedAt = new Date().toISOString();
    console.error("[crawler] Crawl failed:", err.message);
  }

  return state;
}

module.exports = {
  init,
  runCrawl,
  getCrawlStatus,
  getLatestCrawlStatus,
};
