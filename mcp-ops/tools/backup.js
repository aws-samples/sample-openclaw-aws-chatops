// mcp-ops/tools/backup.js — AWS Backup plans, vaults, and EFS backup policy (3 tools)
"use strict";

const CATEGORY = {
  name: "Backup & Recovery",
  description:
    "AWS Backup plans, vaults, and EFS backup policy inspection.",
};

const { z } = require("zod");
const {
  ListBackupPlansCommand,
  ListBackupVaultsCommand,
  ListRecoveryPointsByBackupVaultCommand,
} = require("@aws-sdk/client-backup");
const { DescribeBackupPolicyCommand } = require("@aws-sdk/client-efs");

// ─── Implementation functions ────────────────────────────────────────────────

async function listBackupPlans(backup, args) {
  const { max_results = 20 } = args;
  const resp = await backup.send(new ListBackupPlansCommand({
    MaxResults: Math.min(max_results, 100),
  }));
  const plans = (resp.BackupPlansList || []).map((p) => ({
    name: p.BackupPlanName,
    arn: p.BackupPlanArn,
    creationDate: p.CreationDate,
    versionId: p.VersionId,
  }));
  return { count: plans.length, backup_plans: plans };
}

async function listBackupVaults(backup, args) {
  const { max_results = 20 } = args;
  const resp = await backup.send(new ListBackupVaultsCommand({
    MaxResults: Math.min(max_results, 100),
  }));
  const vaults = await Promise.all(
    (resp.BackupVaultList || []).map(async (v) => {
      let recoveryPointCount = 0;
      try {
        const rp = await backup.send(new ListRecoveryPointsByBackupVaultCommand({
          BackupVaultName: v.BackupVaultName,
          MaxResults: 1,
        }));
        recoveryPointCount = rp.NumberOfRecoveryPoints != null
          ? rp.NumberOfRecoveryPoints
          : (rp.RecoveryPoints || []).length;
      } catch (_) {
        // if vault inaccessible, leave count at 0
      }
      return {
        name: v.BackupVaultName,
        arn: v.BackupVaultArn,
        recoveryPointCount,
        creationDate: v.CreationDate,
      };
    })
  );
  return { count: vaults.length, backup_vaults: vaults };
}

async function describeBackupPolicy(efs, args) {
  const { file_system_id } = args;
  const resp = await efs.send(new DescribeBackupPolicyCommand({
    FileSystemId: file_system_id,
  }));
  return {
    file_system_id,
    backup_policy: resp.BackupPolicy,
  };
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { backup, efs } = clients;

  server.tool(
    "list_backup_plans",
    "List AWS Backup plans with name, ARN, creation date, and version",
    {
      max_results: z.number().optional().describe("Maximum backup plans to return (default: 20, max: 100)"),
    },
    async ({ max_results }) => {
      try {
        const result = await listBackupPlans(backup, { max_results });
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
    "list_backup_vaults",
    "List AWS Backup vaults with name, ARN, recovery point count, and creation date",
    {
      max_results: z.number().optional().describe("Maximum backup vaults to return (default: 20, max: 100)"),
    },
    async ({ max_results }) => {
      try {
        const result = await listBackupVaults(backup, { max_results });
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
    "describe_backup_policy",
    "Get the AWS Backup policy status (ENABLED/DISABLED) for an EFS file system",
    {
      file_system_id: z.string().describe("EFS file system ID (e.g. fs-xxxxxxxx)"),
    },
    async ({ file_system_id }) => {
      try {
        const result = await describeBackupPolicy(efs, { file_system_id });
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
