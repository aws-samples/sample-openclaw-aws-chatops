// mcp-ops/tools/ssm.js — Systems Manager tools (8 tools)
"use strict";

const CATEGORY = {
  name: "Systems Manager",
  description:
    "Query SSM Run Command history, execute commands on instances, manage SSM " +
    "Automation runbooks, and browse SSM documents. Includes safety controls " +
    "requiring explicit confirmation for all write operations.",
};

const { z } = require("zod");
const {
  ListCommandsCommand,
  GetCommandInvocationCommand,
  ListDocumentsCommand,
  DescribeDocumentCommand,
  ListCommandInvocationsCommand,
  StartAutomationExecutionCommand,
  GetAutomationExecutionCommand,
  DescribeAutomationExecutionsCommand,
  StopAutomationExecutionCommand,
} = require("@aws-sdk/client-ssm");

// ─── Implementation functions ────────────────────────────────────────────────

async function listSSMCommands(ssm) {
  const result = await ssm.send(new ListCommandsCommand({ MaxResults: 50 }));
  const commands = (result.Commands || []).map((cmd) => ({
    command_id: cmd.CommandId,
    document_name: cmd.DocumentName,
    status: cmd.Status,
    requested_time: cmd.RequestedDateTime,
    targets: cmd.Targets,
    instance_ids: cmd.InstanceIds,
    comment: cmd.Comment || "",
  }));
  return { count: commands.length, commands: commands };
}

async function getCommandInvocation(ssm, args) {
  const { command_id, instance_id } = args;
  const result = await ssm.send(
    new GetCommandInvocationCommand({
      CommandId: command_id,
      InstanceId: instance_id,
    })
  );
  return {
    command_id: result.CommandId,
    instance_id: result.InstanceId,
    document_name: result.DocumentName,
    status: result.Status,
    status_details: result.StatusDetails,
    standard_output: result.StandardOutputContent || "",
    standard_error: result.StandardErrorContent || "",
    execution_start: result.ExecutionStartDateTime,
    execution_end: result.ExecutionEndDateTime,
  };
}

async function ssmListDocuments(ssm, args) {
  const { document_type, owner, filter_key, filter_value, max_results = 25 } = args;

  const params = { MaxResults: Math.min(max_results, 50) };

  const filters = [];
  if (document_type) {
    filters.push({ Key: "DocumentType", Values: [document_type] });
  }
  if (owner) {
    filters.push({ Key: "Owner", Values: [owner] });
  }
  if (filter_key && filter_value) {
    filters.push({ Key: filter_key, Values: [filter_value] });
  }
  if (filters.length > 0) {
    params.Filters = filters;
  }

  const documents = [];
  let nextToken;
  do {
    if (nextToken) params.NextToken = nextToken;
    const resp = await ssm.send(new ListDocumentsCommand(params));
    for (const doc of resp.DocumentIdentifiers || []) {
      documents.push({
        name: doc.Name,
        type: doc.DocumentType,
        owner: doc.Owner,
        platform_types: doc.PlatformTypes || [],
        schema_version: doc.SchemaVersion,
        description: (doc.Tags || []).find((t) => t.Key === "Description")?.Value || "",
      });
      if (documents.length >= max_results) break;
    }
    nextToken = resp.NextToken;
  } while (nextToken && documents.length < max_results);

  return { count: documents.length, documents };
}

async function ssmDescribeDocument(ssm, args) {
  const { document_name, document_version } = args;

  const params = { Name: document_name };
  if (document_version) params.DocumentVersion = document_version;

  try {
    const resp = await ssm.send(new DescribeDocumentCommand(params));
    const doc = resp.Document || {};

    const parameters = (doc.Parameters || []).map((p) => ({
      name: p.Name,
      type: p.Type,
      description: p.Description || "",
      required: p.DefaultValue === undefined || p.DefaultValue === null,
      default_value: p.DefaultValue || null,
    }));

    return {
      name: doc.Name,
      type: doc.DocumentType,
      owner: doc.Owner,
      description: doc.Description || "",
      schema_version: doc.SchemaVersion,
      platform_types: doc.PlatformTypes || [],
      parameters,
      created_date: doc.CreatedDate,
      document_version: doc.DocumentVersion,
      status: doc.Status,
    };
  } catch (err) {
    if (err.name === "InvalidDocument") {
      return {
        error: `Document '${document_name}' not found. Use ssm_list_documents to find valid document names.`,
      };
    }
    throw err;
  }
}

async function ssmGetCommandOutput(ssm, args) {
  const { command_id, instance_id } = args;

  if (instance_id) {
    // Single instance output
    const result = await ssm.send(
      new GetCommandInvocationCommand({
        CommandId: command_id,
        InstanceId: instance_id,
      })
    );
    return {
      command_id: result.CommandId,
      instance_id: result.InstanceId,
      document_name: result.DocumentName,
      status: result.Status,
      status_details: result.StatusDetails,
      stdout: result.StandardOutputContent || "",
      stderr: result.StandardErrorContent || "",
      execution_start: result.ExecutionStartDateTime,
      execution_end: result.ExecutionEndDateTime,
      response_code: result.ResponseCode,
    };
  }

  // All instances — list invocations
  const resp = await ssm.send(
    new ListCommandInvocationsCommand({
      CommandId: command_id,
      Details: true,
    })
  );
  const invocations = (resp.CommandInvocations || []).map((inv) => ({
    instance_id: inv.InstanceId,
    status: inv.Status,
    status_details: inv.StatusDetails,
    requested_time: inv.RequestedDateTime,
    stdout: (inv.CommandPlugins || [])[0]?.Output || "",
    response_code: (inv.CommandPlugins || [])[0]?.ResponseCode,
  }));

  return {
    command_id,
    target_count: invocations.length,
    completed_count: invocations.filter(
      (i) => i.status === "Success" || i.status === "Failed" || i.status === "TimedOut"
    ).length,
    error_count: invocations.filter(
      (i) => i.status === "Failed" || i.status === "TimedOut"
    ).length,
    invocations,
  };
}

async function ssmStartAutomation(ssm, args) {
  const {
    document_name,
    parameters,
    target_parameter_name,
    targets,
    max_concurrency,
    max_errors,
    confirm,
  } = args;

  if (!confirm) {
    return {
      status: "aborted",
      message:
        "Automation execution aborted — confirm was not set to true. " +
        "Review the automation parameters and set confirm: true to start.",
      document_name,
    };
  }

  const execParams = {
    DocumentName: document_name,
  };

  if (parameters) execParams.Parameters = parameters;
  if (target_parameter_name) execParams.TargetParameterName = target_parameter_name;
  if (targets) execParams.Targets = targets;
  if (max_concurrency) execParams.MaxConcurrency = max_concurrency;
  if (max_errors) execParams.MaxErrors = max_errors;

  const resp = await ssm.send(new StartAutomationExecutionCommand(execParams));

  return {
    automation_execution_id: resp.AutomationExecutionId,
    document_name,
    status: "Pending",
    message:
      "Automation started. Use ssm_get_automation_status to monitor progress.",
  };
}

async function ssmGetAutomationStatus(ssm, args) {
  const { automation_execution_id } = args;

  const resp = await ssm.send(
    new GetAutomationExecutionCommand({
      AutomationExecutionId: automation_execution_id,
    })
  );
  const exec = resp.AutomationExecution || {};

  const steps = (exec.StepExecutions || []).map((s) => ({
    step_name: s.StepName,
    action: s.Action,
    status: s.StepStatus,
    start_time: s.ExecutionStartTime,
    end_time: s.ExecutionEndTime,
    outputs: s.Outputs || {},
    failure_message: s.FailureMessage || null,
  }));

  return {
    automation_execution_id: exec.AutomationExecutionId,
    document_name: exec.DocumentName,
    status: exec.AutomationExecutionStatus,
    start_time: exec.ExecutionStartTime,
    end_time: exec.ExecutionEndTime,
    executed_by: exec.ExecutedBy,
    parameters: exec.Parameters || {},
    outputs: exec.Outputs || {},
    failure_message: exec.FailureMessage || null,
    steps,
  };
}

async function ssmCancelAutomation(ssm, args) {
  const { automation_execution_id, cancel_type = "Cancel", confirm } = args;

  if (!confirm) {
    return {
      status: "aborted",
      message:
        "Cancel aborted — confirm was not set to true. " +
        "Set confirm: true to stop the running automation.",
      automation_execution_id,
    };
  }

  await ssm.send(
    new StopAutomationExecutionCommand({
      AutomationExecutionId: automation_execution_id,
      Type: cancel_type,
    })
  );

  return {
    automation_execution_id,
    status: "Cancelling",
    message: `Automation ${cancel_type === "Cancel" ? "cancellation" : "complete signal"} sent. Use ssm_get_automation_status to verify.`,
  };
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { ssm } = clients;

  // --- Tool 1: list_commands (existing) ---
  server.tool(
    "list_commands",
    "List recent SSM Run Command history",
    {},
    async () => {
      const result = await listSSMCommands(ssm);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool 2: get_command_invocation (existing) ---
  server.tool(
    "get_command_invocation",
    "Get SSM command invocation result for an instance",
    {
      command_id: z.string().describe("SSM command ID"),
      instance_id: z.string().describe("EC2 instance ID"),
    },
    async ({ command_id, instance_id }) => {
      const result = await getCommandInvocation(ssm, { command_id, instance_id });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool 3: ssm_list_documents ---
  server.tool(
    "ssm_list_documents",
    "List SSM documents (Automation, Command, Policy). Use to discover available runbooks before running them.",
    {
      document_type: z
        .enum([
          "Automation",
          "Command",
          "Policy",
          "Session",
          "Package",
        ])
        .optional()
        .describe(
          "Filter by document type. Most common: Automation (multi-step), Command (single-instance)."
        ),
      owner: z
        .enum(["Self", "Amazon", "ThirdParty", "Private"])
        .optional()
        .describe(
          '"Self" = custom docs, "Amazon" = AWS-managed. Omit for all.'
        ),
      filter_key: z
        .string()
        .optional()
        .describe('Additional filter key (e.g., "Name")'),
      filter_value: z
        .string()
        .optional()
        .describe("Value for the additional filter"),
      max_results: z
        .number()
        .min(1)
        .max(50)
        .optional()
        .describe("Maximum documents to return (default: 25)"),
    },
    async (args) => {
      const result = await ssmListDocuments(ssm, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool 4: ssm_describe_document ---
  server.tool(
    "ssm_describe_document",
    "Get parameter schema and description for an SSM document. Always call before running a document.",
    {
      document_name: z
        .string()
        .describe(
          'Exact document name (e.g., "AWS-RunShellScript", "AWS-RunPatchBaseline")'
        ),
      document_version: z
        .string()
        .optional()
        .describe('Version or "$LATEST" (default: active version)'),
    },
    async (args) => {
      const result = await ssmDescribeDocument(ssm, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool 5: ssm_get_command_output ---
  server.tool(
    "ssm_get_command_output",
    "Get stdout/stderr for a Run Command. Provide instance_id for single instance or omit for aggregate status.",
    {
      command_id: z.string().describe("SSM CommandId (from list_commands)"),
      instance_id: z
        .string()
        .optional()
        .describe(
          "Specific instance ID. Omit to get aggregate status across all targets."
        ),
    },
    async (args) => {
      const result = await ssmGetCommandOutput(ssm, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool 6: ssm_start_automation ---
  server.tool(
    "ssm_start_automation",
    "Start an SSM Automation runbook. REQUIRES confirm: true. Returns execution ID for monitoring.",
    {
      document_name: z
        .string()
        .describe(
          'SSM Automation document (e.g., "AWS-RestartEC2Instance", "AWS-RunPatchBaseline")'
        ),
      parameters: z
        .record(z.array(z.string()))
        .optional()
        .describe(
          'Automation parameters as { paramName: ["value1"] }'
        ),
      target_parameter_name: z
        .string()
        .optional()
        .describe(
          "Parameter name to target multiple resources (e.g., InstanceId)"
        ),
      targets: z
        .array(
          z.object({
            Key: z.string(),
            Values: z.array(z.string()),
          })
        )
        .optional()
        .describe("Targets for multi-resource automation"),
      max_concurrency: z
        .string()
        .optional()
        .describe('Max concurrent targets (e.g., "10", "50%")'),
      max_errors: z
        .string()
        .optional()
        .describe('Max errors before stopping (e.g., "5", "10%")'),
      confirm: z
        .boolean()
        .describe(
          "Must be true to start. Any other value aborts."
        ),
    },
    async (args) => {
      const result = await ssmStartAutomation(ssm, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool 7: ssm_get_automation_status ---
  server.tool(
    "ssm_get_automation_status",
    "Get status and step details for an SSM Automation execution.",
    {
      automation_execution_id: z
        .string()
        .describe("Automation execution ID from ssm_start_automation"),
    },
    async (args) => {
      const result = await ssmGetAutomationStatus(ssm, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool 8: ssm_cancel_automation ---
  server.tool(
    "ssm_cancel_automation",
    "Cancel a running SSM Automation execution. REQUIRES confirm: true.",
    {
      automation_execution_id: z
        .string()
        .describe("Automation execution ID to cancel"),
      cancel_type: z
        .enum(["Cancel", "Complete"])
        .optional()
        .describe(
          '"Cancel" stops immediately, "Complete" signals graceful stop (default: Cancel)'
        ),
      confirm: z
        .boolean()
        .describe("Must be true to cancel. Any other value aborts."),
    },
    async (args) => {
      const result = await ssmCancelAutomation(ssm, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

module.exports = { CATEGORY, registerTools };
