// mcp-ops/tools/storage.js — S3, RDS, SQS, SNS, EBS (8 tools)
"use strict";

const CATEGORY = {
  name: "Storage & Messaging",
  description:
    "Manage S3 buckets and objects, inspect RDS database instances, list and " +
    "inspect SQS queues with message counts, publish SNS notifications, and " +
    "inspect EBS volumes and snapshots. Covers data storage, relational " +
    "databases, asynchronous messaging, and block storage.",
};

const { z } = require("zod");
const { ListBucketsCommand, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const { DescribeVolumesCommand, DescribeSnapshotsCommand } = require("@aws-sdk/client-ec2");
const { DescribeDBInstancesCommand } = require("@aws-sdk/client-rds");
const { ListQueuesCommand, GetQueueAttributesCommand } = require("@aws-sdk/client-sqs");
const { PublishCommand } = require("@aws-sdk/client-sns");

// ─── Implementation functions ────────────────────────────────────────────────

async function listBuckets(s3) {
  const result = await s3.send(new ListBucketsCommand({}));
  const buckets = (result.Buckets || []).map((b) => ({
    name: b.Name,
    creation_date: b.CreationDate,
  }));
  return { count: buckets.length, buckets: buckets };
}

async function listObjects(s3, args) {
  const { bucket_name, prefix, max_keys } = args;
  const params = { Bucket: bucket_name };
  if (prefix) params.Prefix = prefix;
  if (max_keys) params.MaxKeys = max_keys;

  const result = await s3.send(new ListObjectsV2Command(params));
  const objects = (result.Contents || []).map((o) => ({
    key: o.Key,
    size: o.Size,
    last_modified: o.LastModified,
    storage_class: o.StorageClass,
  }));
  return {
    bucket: bucket_name,
    prefix: prefix || "",
    count: objects.length,
    is_truncated: result.IsTruncated || false,
    objects: objects,
  };
}

async function describeDBInstances(rds) {
  const result = await rds.send(new DescribeDBInstancesCommand({}));
  const instances = (result.DBInstances || []).map((db) => ({
    id: db.DBInstanceIdentifier,
    engine: db.Engine,
    engine_version: db.EngineVersion,
    status: db.DBInstanceStatus,
    instance_class: db.DBInstanceClass,
    storage: db.AllocatedStorage,
    multi_az: db.MultiAZ,
    endpoint: db.Endpoint
      ? db.Endpoint.Address + ":" + db.Endpoint.Port
      : "",
    created: db.InstanceCreateTime,
  }));
  return { count: instances.length, db_instances: instances };
}

async function listQueues(sqs) {
  const result = await sqs.send(new ListQueuesCommand({}));
  const urls = result.QueueUrls || [];
  return {
    count: urls.length,
    queues: urls.map((url) => ({
      url: url,
      name: url.split("/").pop(),
    })),
  };
}

async function getQueueAttributes(sqs, args) {
  const { queue_url } = args;
  const result = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: queue_url,
      AttributeNames: ["All"],
    })
  );
  const attrs = result.Attributes || {};
  return {
    queue_url: queue_url,
    approximate_messages: parseInt(attrs.ApproximateNumberOfMessages || "0", 10),
    approximate_messages_not_visible: parseInt(
      attrs.ApproximateNumberOfMessagesNotVisible || "0",
      10
    ),
    approximate_messages_delayed: parseInt(
      attrs.ApproximateNumberOfMessagesDelayed || "0",
      10
    ),
    visibility_timeout: attrs.VisibilityTimeout,
    message_retention_period: attrs.MessageRetentionPeriod,
    created: attrs.CreatedTimestamp,
    last_modified: attrs.LastModifiedTimestamp,
  };
}

async function publishNotification(sns, args) {
  const { topic_arn, subject, message } = args;
  const result = await sns.send(
    new PublishCommand({
      TopicArn: topic_arn,
      Subject: subject,
      Message: message,
    })
  );
  return { message_id: result.MessageId, topic_arn: topic_arn };
}

async function describeVolumes(ec2, args) {
  const { volume_ids, max_results = 50 } = args;
  const params = { MaxResults: Math.min(max_results, 500) };
  if (volume_ids && volume_ids.length > 0) params.VolumeIds = volume_ids;
  const result = await ec2.send(new DescribeVolumesCommand(params));
  const volumes = (result.Volumes || []).map((v) => ({
    volumeId: v.VolumeId,
    size: v.Size,
    type: v.VolumeType,
    state: v.State,
    encrypted: v.Encrypted,
    attachments: (v.Attachments || []).map((a) => ({
      instanceId: a.InstanceId,
      device: a.Device,
      state: a.State,
    })),
    tags: (v.Tags || []).reduce((acc, t) => { acc[t.Key] = t.Value; return acc; }, {}),
  }));
  return { count: volumes.length, volumes };
}

async function describeSnapshots(ec2, args) {
  const { max_results = 20 } = args;
  const result = await ec2.send(new DescribeSnapshotsCommand({
    OwnerIds: ["self"],
    MaxResults: Math.min(max_results, 1000),
  }));
  const snapshots = (result.Snapshots || []).map((s) => ({
    snapshotId: s.SnapshotId,
    volumeId: s.VolumeId,
    size: s.VolumeSize,
    state: s.State,
    startTime: s.StartTime,
    encrypted: s.Encrypted,
    description: s.Description,
  }));
  return { count: snapshots.length, snapshots };
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { s3, rds, sqs, sns, ec2 } = clients;

  server.tool(
    "list_buckets",
    "List S3 buckets with creation date",
    {},
    async () => {
      const result = await listBuckets(s3);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "list_objects",
    "List objects in an S3 bucket",
    {
      bucket_name: z.string().describe("S3 bucket name"),
      prefix: z.string().optional().describe("Object key prefix filter (optional)"),
      max_keys: z.number().optional().describe("Maximum number of objects to return (optional, default: 1000)"),
    },
    async ({ bucket_name, prefix, max_keys }) => {
      const result = await listObjects(s3, { bucket_name, prefix, max_keys });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_db_instances",
    "List RDS database instances with engine, status, and size",
    {},
    async () => {
      const result = await describeDBInstances(rds);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "list_queues",
    "List SQS queues",
    {},
    async () => {
      const result = await listQueues(sqs);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "get_queue_attributes",
    "Get SQS queue attributes including message count and age",
    {
      queue_url: z.string().describe("SQS queue URL"),
    },
    async ({ queue_url }) => {
      const result = await getQueueAttributes(sqs, { queue_url });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "publish_notification",
    "Send an SNS notification to a topic",
    {
      topic_arn: z.string().describe("SNS topic ARN"),
      subject: z.string().describe("Notification subject"),
      message: z.string().describe("Notification message body"),
    },
    async ({ topic_arn, subject, message }) => {
      const result = await publishNotification(sns, { topic_arn, subject, message });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "describe_volumes",
    "List EBS volumes with size, type, state, encryption, attachments, and tags",
    {
      volume_ids: z.array(z.string()).optional().describe("Specific volume IDs to describe (optional — lists all if omitted)"),
      max_results: z.number().optional().describe("Maximum volumes to return (default: 50, max: 500)"),
    },
    async ({ volume_ids, max_results }) => {
      try {
        const result = await describeVolumes(ec2, { volume_ids, max_results });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: err.message }, null, 2) }],
        };
      }
    }
  );

  server.tool(
    "describe_snapshots",
    "List EBS snapshots owned by this account with size, state, encryption, and description",
    {
      max_results: z.number().optional().describe("Maximum snapshots to return (default: 20, max: 1000)"),
    },
    async ({ max_results }) => {
      try {
        const result = await describeSnapshots(ec2, { max_results });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: err.message }, null, 2) }],
        };
      }
    }
  );
}

module.exports = { CATEGORY, registerTools };
