// mcp-ops/tools/cfn.js — CloudFormation stacks (1 tool)
"use strict";

const CATEGORY = {
  name: "CloudFormation",
  description:
    "Inspect CloudFormation stacks. List stacks with their deployment status, " +
    "creation and update timestamps, descriptions, and output values.",
};

const { z } = require("zod");
const { DescribeStacksCommand } = require("@aws-sdk/client-cloudformation");

// ─── Implementation functions ────────────────────────────────────────────────

async function describeStacks(cloudformation, args) {
  const params = {};
  if (args.stack_name) params.StackName = args.stack_name;

  const result = await cloudformation.send(new DescribeStacksCommand(params));
  const stacks = (result.Stacks || []).map((s) => ({
    name: s.StackName,
    status: s.StackStatus,
    created: s.CreationTime,
    updated: s.LastUpdatedTime,
    description: s.Description,
    outputs: (s.Outputs || []).reduce((acc, o) => {
      acc[o.OutputKey] = o.OutputValue;
      return acc;
    }, {}),
  }));
  return { count: stacks.length, stacks: stacks };
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { cloudformation } = clients;

  server.tool(
    "describe_stacks",
    "List CloudFormation stacks with status and outputs",
    {
      stack_name: z.string().optional().describe("Specific stack name or prefix (optional — lists all if omitted)"),
    },
    async ({ stack_name }) => {
      const result = await describeStacks(cloudformation, { stack_name });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

module.exports = { CATEGORY, registerTools };
