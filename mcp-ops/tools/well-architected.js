// mcp-ops/tools/well-architected.js — Well-Architected reviews (16 tools)
"use strict";

const CATEGORY = {
  name: "Well-Architected",
  description:
    "Complete CRUD lifecycle for AWS Well-Architected Tool reviews. Create and " +
    "manage workloads, list review questions by pillar with risk assessments, " +
    "answer questions by selecting best practices, create milestone snapshots, " +
    "manage lenses, retrieve improvement recommendations, and generate " +
    "cross-workload consolidated reports.",
};

const { z } = require("zod");
const {
  ListAnswersCommand,
  ListLensReviewImprovementsCommand,
  GetLensReviewCommand,
  ListWorkloadsCommand,
  GetWorkloadCommand,
  CreateWorkloadCommand,
  UpdateWorkloadCommand,
  DeleteWorkloadCommand,
  GetAnswerCommand,
  UpdateAnswerCommand,
  CreateMilestoneCommand,
  ListMilestonesCommand,
  ListLensesCommand,
  AssociateLensesCommand,
  DisassociateLensesCommand,
  GetConsolidatedReportCommand,
} = require("@aws-sdk/client-wellarchitected");

const crypto = require("crypto");

// ─── Existing Implementation functions ───────────────────────────────────────

async function waListQuestions(wa, args) {
  const { workloadId, pillarId, lensAlias = "wellarchitected" } = args;
  const answers = [];
  let nextToken;
  do {
    const resp = await wa.send(new ListAnswersCommand({
      WorkloadId: workloadId, LensAlias: lensAlias,
      PillarId: pillarId, NextToken: nextToken, MaxResults: 50
    }));
    answers.push(...(resp.AnswerSummaries || []));
    nextToken = resp.NextToken;
  } while (nextToken);
  return answers.map(a => ({
    questionId: a.QuestionId, questionTitle: a.QuestionTitle,
    pillarId: a.PillarId, risk: a.Risk,
    selectedChoices: a.SelectedChoices?.length || 0,
    totalChoices: a.Choices?.length || 0
  }));
}

async function waGetImprovements(wa, args) {
  const { workloadId, pillarId, lensAlias = "wellarchitected" } = args;
  const items = [];
  let nextToken;
  do {
    const resp = await wa.send(new ListLensReviewImprovementsCommand({
      WorkloadId: workloadId, LensAlias: lensAlias,
      PillarId: pillarId, NextToken: nextToken, MaxResults: 50
    }));
    items.push(...(resp.ImprovementSummaries || []));
    nextToken = resp.NextToken;
  } while (nextToken);
  return items.map(i => ({
    questionId: i.QuestionId, questionTitle: i.QuestionTitle,
    pillarId: i.PillarId, risk: i.Risk,
    improvementPlanUrl: i.ImprovementPlanUrl
  }));
}

async function waGetReview(wa, args) {
  const { workloadId, lensAlias = "wellarchitected" } = args;
  const resp = await wa.send(new GetLensReviewCommand({
    WorkloadId: workloadId, LensAlias: lensAlias
  }));
  const review = resp.LensReview || {};
  return {
    lensAlias: review.LensAlias, lensName: review.LensName,
    riskCounts: review.RiskCounts, updatedAt: review.UpdatedAt,
    pillarReviewSummaries: (review.PillarReviewSummaries || []).map(p => ({
      pillarId: p.PillarId, pillarName: p.PillarName, riskCounts: p.RiskCounts
    }))
  };
}

// ─── New Implementation functions ────────────────────────────────────────────

async function waListWorkloads(wa, args) {
  const { name_prefix, max_results = 50 } = args;
  const workloads = [];
  let nextToken;
  do {
    const params = { MaxResults: Math.min(max_results, 50) };
    if (name_prefix) params.WorkloadNamePrefix = name_prefix;
    if (nextToken) params.NextToken = nextToken;
    const resp = await wa.send(new ListWorkloadsCommand(params));
    workloads.push(...(resp.WorkloadSummaries || []));
    nextToken = resp.NextToken;
  } while (nextToken);

  return {
    count: workloads.length,
    workloads: workloads.map(w => ({
      workloadId: w.WorkloadId,
      workloadName: w.WorkloadName,
      owner: w.Owner,
      lenses: w.Lenses || [],
      riskCounts: w.RiskCounts || {},
      improvementStatus: w.ImprovementStatus,
      updatedAt: w.UpdatedAt,
    })),
  };
}

async function waGetWorkload(wa, args) {
  const { workload_id } = args;
  const resp = await wa.send(new GetWorkloadCommand({ WorkloadId: workload_id }));
  const w = resp.Workload || {};
  return {
    workloadId: w.WorkloadId,
    workloadName: w.WorkloadName,
    workloadArn: w.WorkloadArn,
    description: w.Description,
    owner: w.Owner,
    environment: w.Environment,
    awsRegions: w.AwsRegions || [],
    reviewOwner: w.ReviewOwner,
    industry: w.Industry,
    industryType: w.IndustryType,
    lenses: w.Lenses || [],
    riskCounts: w.RiskCounts || {},
    improvementStatus: w.ImprovementStatus,
    updatedAt: w.UpdatedAt,
    notes: w.Notes || null,
  };
}

async function waCreateWorkload(wa, args) {
  const {
    workload_name, description, environment, review_owner,
    aws_regions, non_aws_regions, lenses, industry_type, industry, notes, tags,
  } = args;

  if (!aws_regions?.length && !non_aws_regions?.length) {
    return { error: "At least one of aws_regions or non_aws_regions is required." };
  }

  const params = {
    WorkloadName: workload_name,
    Description: description,
    Environment: environment,
    ReviewOwner: review_owner,
    Lenses: lenses || ["wellarchitected"],
    ClientRequestToken: crypto.randomUUID(),
  };
  if (aws_regions) params.AwsRegions = aws_regions;
  if (non_aws_regions) params.NonAwsRegions = non_aws_regions;
  if (industry_type) params.IndustryType = industry_type;
  if (industry) params.Industry = industry;
  if (notes) params.Notes = notes;
  if (tags) params.Tags = tags;

  const resp = await wa.send(new CreateWorkloadCommand(params));
  return {
    workloadId: resp.WorkloadId,
    workloadArn: resp.WorkloadArn,
    workloadName: workload_name,
    message: "Workload created. Next step: call wa_list_questions with workloadId and a pillarId to begin the review.",
  };
}

async function waUpdateWorkload(wa, args) {
  const {
    workload_id, workload_name, description, environment,
    review_owner, aws_regions, improvement_status, notes, industry_type,
  } = args;

  const params = { WorkloadId: workload_id };
  const updatedFields = [];
  if (workload_name !== undefined) { params.WorkloadName = workload_name; updatedFields.push("workloadName"); }
  if (description !== undefined) { params.Description = description; updatedFields.push("description"); }
  if (environment !== undefined) { params.Environment = environment; updatedFields.push("environment"); }
  if (review_owner !== undefined) { params.ReviewOwner = review_owner; updatedFields.push("reviewOwner"); }
  if (aws_regions !== undefined) { params.AwsRegions = aws_regions; updatedFields.push("awsRegions"); }
  if (improvement_status !== undefined) { params.ImprovementStatus = improvement_status; updatedFields.push("improvementStatus"); }
  if (notes !== undefined) { params.Notes = notes; updatedFields.push("notes"); }
  if (industry_type !== undefined) { params.IndustryType = industry_type; updatedFields.push("industryType"); }

  const resp = await wa.send(new UpdateWorkloadCommand(params));
  const w = resp.Workload || {};
  return {
    workloadId: w.WorkloadId,
    workloadName: w.WorkloadName,
    updatedFields,
    message: "Workload updated successfully.",
  };
}

async function waDeleteWorkload(wa, args) {
  const { workload_id, confirm } = args;
  if (!confirm) {
    return {
      status: "aborted",
      message: `Deletion aborted — confirm was not set to true. To delete workload ${workload_id}, call wa_delete_workload again with confirm: true.`,
      warning: "Deletion is permanent and cannot be undone. All review data, milestones, and answers will be lost.",
    };
  }

  await wa.send(new DeleteWorkloadCommand({
    WorkloadId: workload_id,
    ClientRequestToken: crypto.randomUUID(),
  }));
  return {
    status: "deleted",
    workloadId: workload_id,
    message: "Workload deleted permanently.",
  };
}

async function waGetAnswer(wa, args) {
  const { workload_id, question_id, lens_alias = "wellarchitected", milestone_number } = args;
  const params = {
    WorkloadId: workload_id,
    QuestionId: question_id,
    LensAlias: lens_alias,
  };
  if (milestone_number !== undefined) params.MilestoneNumber = milestone_number;

  const resp = await wa.send(new GetAnswerCommand(params));
  const a = resp.Answer || {};
  return {
    workloadId: workload_id,
    questionId: a.QuestionId,
    questionTitle: a.QuestionTitle,
    questionDescription: a.QuestionDescription,
    pillarId: a.PillarId,
    risk: a.Risk,
    isApplicable: a.IsApplicable !== false,
    selectedChoices: a.SelectedChoices || [],
    notes: a.Notes || null,
    choices: (a.Choices || []).map(c => ({
      choiceId: c.ChoiceId,
      title: c.Title,
      description: c.Description,
      selected: (a.SelectedChoices || []).includes(c.ChoiceId),
    })),
    improvementPlanUrl: a.ImprovementPlanUrl || null,
  };
}

async function waAnswerQuestion(wa, args) {
  const {
    workload_id, question_id, lens_alias = "wellarchitected",
    selected_choice_ids, notes, is_applicable, not_applicable_reason,
  } = args;

  const params = {
    WorkloadId: workload_id,
    QuestionId: question_id,
    LensAlias: lens_alias,
    SelectedChoices: selected_choice_ids,
  };
  if (notes !== undefined) params.Notes = notes;
  if (is_applicable !== undefined) params.IsApplicable = is_applicable;
  if (not_applicable_reason !== undefined) params.Reason = not_applicable_reason;

  const resp = await wa.send(new UpdateAnswerCommand(params));
  const a = resp.Answer || {};

  const result = {
    workloadId: workload_id,
    questionId: a.QuestionId,
    questionTitle: a.QuestionTitle,
    pillarId: a.PillarId,
    risk: a.Risk,
    selectedChoices: a.SelectedChoices || [],
    totalChoices: (a.Choices || []).length,
    isApplicable: a.IsApplicable !== false,
    notes: a.Notes || null,
    message: `Answer recorded. ${(a.SelectedChoices || []).length} of ${(a.Choices || []).length} best practices selected.`,
  };

  if ((a.SelectedChoices || []).length === 0 && selected_choice_ids.length > 0) {
    result.warning = "No choices were recognized. Verify choice IDs using wa_get_answer.";
  }

  return result;
}

async function waCreateMilestone(wa, args) {
  const { workload_id, milestone_name } = args;
  const resp = await wa.send(new CreateMilestoneCommand({
    WorkloadId: workload_id,
    MilestoneName: milestone_name,
    ClientRequestToken: crypto.randomUUID(),
  }));
  return {
    workloadId: resp.WorkloadId,
    milestoneNumber: resp.MilestoneNumber,
    milestoneName: milestone_name,
    message: `Milestone #${resp.MilestoneNumber} created. This is an immutable snapshot of the review state as of ${new Date().toISOString().split("T")[0]}.`,
  };
}

async function waListMilestones(wa, args) {
  const { workload_id } = args;
  const milestones = [];
  let nextToken;
  do {
    const params = { WorkloadId: workload_id, MaxResults: 50 };
    if (nextToken) params.NextToken = nextToken;
    const resp = await wa.send(new ListMilestonesCommand(params));
    milestones.push(...(resp.MilestoneSummaries || []));
    nextToken = resp.NextToken;
  } while (nextToken);

  const result = {
    workloadId: workload_id,
    count: milestones.length,
    milestones: milestones.map(m => ({
      milestoneNumber: m.MilestoneNumber,
      milestoneName: m.MilestoneName,
      recordedAt: m.RecordedAt,
      riskCounts: m.WorkloadSummary?.RiskCounts || {},
    })),
  };

  // Compute trend if 2+ milestones
  if (milestones.length >= 2) {
    const first = result.milestones[0].riskCounts.HIGH || 0;
    const last = result.milestones[result.milestones.length - 1].riskCounts.HIGH || 0;
    const delta = last - first;
    result.trend = {
      high_risk_delta: delta,
      message: `HIGH risk items ${delta <= 0 ? "reduced" : "increased"} from ${first} to ${last} across ${milestones.length} milestones.`,
    };
  }

  return result;
}

async function waListLenses(wa, args) {
  const { lens_type, lens_status = "PUBLISHED", name_filter } = args;
  const lenses = [];
  let nextToken;
  do {
    const params = { MaxResults: 50 };
    if (lens_type && lens_type !== "ALL") params.LensType = lens_type;
    if (lens_status && lens_status !== "ALL") params.LensStatus = lens_status;
    if (name_filter) params.LensName = name_filter;
    if (nextToken) params.NextToken = nextToken;
    const resp = await wa.send(new ListLensesCommand(params));
    lenses.push(...(resp.LensSummaries || []));
    nextToken = resp.NextToken;
  } while (nextToken);

  return {
    count: lenses.length,
    lenses: lenses.map(l => ({
      lensAlias: l.LensAlias,
      lensArn: l.LensArn,
      lensName: l.LensName,
      lensType: l.LensType,
      lensVersion: l.LensVersion,
      lensStatus: l.LensStatus,
      description: l.Description || null,
      owner: l.Owner || null,
    })),
  };
}

async function waAssociateLens(wa, args) {
  const { workload_id, lens_aliases } = args;
  await wa.send(new AssociateLensesCommand({
    WorkloadId: workload_id,
    LensAliases: lens_aliases,
  }));
  return {
    workloadId: workload_id,
    lensesAdded: lens_aliases,
    message: `${lens_aliases.length} lens(es) associated. Call wa_list_questions with the new lensAlias to begin reviewing those questions.`,
  };
}

async function waDisassociateLens(wa, args) {
  const { workload_id, lens_aliases, confirm } = args;
  if (!confirm) {
    return {
      status: "aborted",
      message: "Disassociation aborted. All answers for the disassociated lens will be permanently deleted. Set confirm: true to proceed.",
      lensesToRemove: lens_aliases,
    };
  }

  await wa.send(new DisassociateLensesCommand({
    WorkloadId: workload_id,
    LensAliases: lens_aliases,
  }));
  return {
    status: "disassociated",
    workloadId: workload_id,
    lensesRemoved: lens_aliases,
    message: "Lens(es) removed. All review data for these lenses has been deleted.",
  };
}

async function waConsolidatedReport(wa, args) {
  const { include_shared = false, max_workloads } = args;
  const metrics = [];
  let nextToken;
  do {
    const params = { Format: "JSON" };
    if (include_shared) params.IncludeSharedResources = true;
    if (nextToken) params.NextToken = nextToken;
    const resp = await wa.send(new GetConsolidatedReportCommand(params));
    metrics.push(...(resp.Metrics || []));
    nextToken = resp.NextToken;
  } while (nextToken);

  const workloads = max_workloads ? metrics.slice(0, max_workloads) : metrics;

  // Aggregate totals
  let totalHigh = 0, totalMedium = 0, totalLow = 0, totalNone = 0;
  const workloadResults = workloads.map(m => {
    const risks = m.RiskCounts || {};
    totalHigh += risks.HIGH || 0;
    totalMedium += risks.MEDIUM || 0;
    totalLow += risks.LOW || 0;
    totalNone += risks.NONE || 0;
    return {
      workloadId: m.WorkloadId,
      workloadName: m.WorkloadName,
      workloadArn: m.WorkloadArn,
      updatedAt: m.UpdatedAt,
      lensCount: (m.Lenses || []).length,
      riskCounts: risks,
    };
  });

  const result = {
    generatedAt: new Date().toISOString(),
    totalWorkloads: workloadResults.length,
    accountSummary: { totalHigh, totalMedium, totalLow, totalNone },
    workloads: workloadResults,
  };

  if (workloadResults.length === 0) {
    result.message = "No workloads found. Create a workload with wa_create_workload to get started.";
  } else {
    result.message = `${workloadResults.length} workloads reviewed. ${totalHigh} HIGH risk items require attention.`;
  }

  return result;
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { wa } = clients;

  // --- Existing 3 tools ---

  server.tool(
    "wa_list_questions",
    "List Well-Architected review questions for a pillar with risk levels",
    {
      workloadId: z.string().describe("Well-Architected workload ID"),
      pillarId: z.string().describe("Pillar ID (e.g. security, costOptimization, reliability, performance, operationalExcellence, sustainability)"),
      lensAlias: z.string().optional().describe('Lens alias (default: "wellarchitected")'),
    },
    async ({ workloadId, pillarId, lensAlias }) => {
      const result = await waListQuestions(wa, { workloadId, pillarId, lensAlias });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "wa_get_improvements",
    "Get Well-Architected improvement recommendations for a pillar",
    {
      workloadId: z.string().describe("Well-Architected workload ID"),
      pillarId: z.string().describe("Pillar ID (e.g. security, costOptimization)"),
      lensAlias: z.string().optional().describe('Lens alias (default: "wellarchitected")'),
    },
    async ({ workloadId, pillarId, lensAlias }) => {
      const result = await waGetImprovements(wa, { workloadId, pillarId, lensAlias });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "wa_get_review",
    "Get Well-Architected lens review summary with risk counts per pillar",
    {
      workloadId: z.string().describe("Well-Architected workload ID"),
      lensAlias: z.string().optional().describe('Lens alias (default: "wellarchitected")'),
    },
    async ({ workloadId, lensAlias }) => {
      const result = await waGetReview(wa, { workloadId, lensAlias });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- New 13 tools ---

  server.tool(
    "wa_list_workloads",
    "List all Well-Architected workloads with risk counts, lenses, and improvement status",
    {
      name_prefix: z.string().optional().describe("Filter workloads whose name starts with this string"),
      max_results: z.number().int().min(1).max(50).optional().describe("Maximum results per page (default: 50)"),
    },
    async (args) => {
      const result = await waListWorkloads(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_get_workload",
    "Get full workload details including description, regions, review owner, environment, lenses, and risk counts",
    {
      workload_id: z.string().describe("32-character workload ID"),
    },
    async (args) => {
      const result = await waGetWorkload(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_create_workload",
    "Create a new Well-Architected workload. Requires name, description, environment, and review owner.",
    {
      workload_name: z.string().min(3).max(100).describe("Workload name (must be unique in the account)"),
      description: z.string().min(3).max(250).describe("What this workload does"),
      environment: z.enum(["PRODUCTION", "PREPRODUCTION"]).describe("Deployment environment"),
      review_owner: z.string().max(255).describe("Name or email of the review owner"),
      aws_regions: z.array(z.string()).optional().describe('AWS region codes (e.g., ["us-east-1"]). At least one of aws_regions or non_aws_regions required.'),
      non_aws_regions: z.array(z.string()).optional().describe("Non-AWS region names"),
      lenses: z.array(z.string()).optional().describe('Lens aliases to associate (default: ["wellarchitected"])'),
      industry_type: z.string().optional().describe("Industry type (e.g., InfoTech, Financial Services)"),
      industry: z.string().optional().describe("Specific industry name"),
      notes: z.string().max(2084).optional().describe("Free-form notes"),
      tags: z.record(z.string()).optional().describe("Key/value tags to attach to the workload"),
    },
    async (args) => {
      const result = await waCreateWorkload(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_update_workload",
    "Update workload properties. Only provided fields are updated.",
    {
      workload_id: z.string().describe("32-character workload ID"),
      workload_name: z.string().min(3).max(100).optional().describe("New workload name"),
      description: z.string().min(3).max(250).optional().describe("Updated description"),
      environment: z.enum(["PRODUCTION", "PREPRODUCTION"]).optional().describe("Updated environment"),
      review_owner: z.string().optional().describe("Updated review owner"),
      aws_regions: z.array(z.string()).optional().describe("Updated region list (replaces existing)"),
      improvement_status: z.enum(["NOT_APPLICABLE", "NOT_STARTED", "IN_PROGRESS", "COMPLETE", "RISK_ACKNOWLEDGED"]).optional().describe("Manually set improvement status"),
      notes: z.string().max(2084).optional().describe("Updated notes"),
      industry_type: z.string().optional().describe("Updated industry type"),
    },
    async (args) => {
      const result = await waUpdateWorkload(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_delete_workload",
    "Permanently delete a workload and all review data. Requires confirm: true.",
    {
      workload_id: z.string().describe("32-character workload ID"),
      confirm: z.boolean().describe("Must be true to execute deletion. Any other value aborts."),
    },
    async (args) => {
      const result = await waDeleteWorkload(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_get_answer",
    "Get current answer for a specific question including all choices and selection state",
    {
      workload_id: z.string().describe("Workload ID"),
      question_id: z.string().describe("Question ID (from wa_list_questions output)"),
      lens_alias: z.string().optional().describe('Lens alias (default: "wellarchitected")'),
      milestone_number: z.number().int().min(1).max(100).optional().describe("Retrieve historical answer from a specific milestone"),
    },
    async (args) => {
      const result = await waGetAnswer(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_answer_question",
    "Answer a review question by selecting best practices. Replaces entire selection — merge with existing if needed.",
    {
      workload_id: z.string().describe("Workload ID"),
      question_id: z.string().describe("Question ID"),
      lens_alias: z.string().optional().describe('Lens alias (default: "wellarchitected")'),
      selected_choice_ids: z.array(z.string()).describe("Choice IDs that apply. Pass empty array to clear all selections."),
      notes: z.string().max(2084).optional().describe("Contextual notes about this answer"),
      is_applicable: z.boolean().optional().describe("Set false to mark the question as not applicable"),
      not_applicable_reason: z.enum(["OUT_OF_SCOPE", "BUSINESS_PRIORITIES", "ARCHITECTURE_CONSTRAINTS", "OTHER", "NONE"]).optional().describe("Required if is_applicable: false"),
    },
    async (args) => {
      const result = await waAnswerQuestion(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_create_milestone",
    "Create a named milestone that snapshots the current review state. Immutable once created.",
    {
      workload_id: z.string().describe("Workload ID"),
      milestone_name: z.string().min(3).max(100).describe('Human-readable name (e.g., "Q1 2026 Review")'),
    },
    async (args) => {
      const result = await waCreateMilestone(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_list_milestones",
    "List all milestones for a workload with risk count trends",
    {
      workload_id: z.string().describe("Workload ID"),
    },
    async (args) => {
      const result = await waListMilestones(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_list_lenses",
    "List available lenses (AWS official and custom) that can be associated with workloads",
    {
      lens_type: z.enum(["AWS_OFFICIAL", "CUSTOM_SHARED", "CUSTOM_SELF", "ALL"]).optional().describe('Filter by lens type (default: ALL)'),
      lens_status: z.enum(["ALL", "DRAFT", "PUBLISHED"]).optional().describe('Filter by status (default: PUBLISHED)'),
      name_filter: z.string().optional().describe("Filter by lens name substring"),
    },
    async (args) => {
      const result = await waListLenses(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_associate_lens",
    "Add one or more lenses to a workload for review",
    {
      workload_id: z.string().describe("Workload ID"),
      lens_aliases: z.array(z.string()).min(1).describe("Lens aliases or ARNs to associate"),
    },
    async (args) => {
      const result = await waAssociateLens(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_disassociate_lens",
    "Remove lenses from a workload. All review data for removed lenses is permanently deleted. Requires confirm: true.",
    {
      workload_id: z.string().describe("Workload ID"),
      lens_aliases: z.array(z.string()).min(1).describe("Lens aliases or ARNs to remove"),
      confirm: z.boolean().describe("Must be true to execute. Aborts if false."),
    },
    async (args) => {
      const result = await waDisassociateLens(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "wa_consolidated_report",
    "Cross-workload risk summary for the entire account. Executive dashboard view.",
    {
      include_shared: z.boolean().optional().describe("Include workloads shared with this account (default: false)"),
      max_workloads: z.number().int().min(1).max(100).optional().describe("Maximum workloads to include (default: all)"),
    },
    async (args) => {
      const result = await waConsolidatedReport(wa, args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );
}

module.exports = { CATEGORY, registerTools };
