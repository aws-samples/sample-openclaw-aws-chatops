// mcp-knowledge/server.js — OpenSearch RAG MCP server (HTTP transport)
// CommonJS (Lesson #9 — OpenSearch SDK doesn't work with ESM)
// Per-request McpServer (Lesson #31 — single-connection crash fix)
// Streamable HTTP on configurable port (default 8001) via PORT env var
"use strict";

const express = require("express");
const { Client } = require("@opensearch-project/opensearch");
const { defaultProvider } = require("@aws-sdk/credential-provider-node");
const { AwsSigv4Signer } = require("@opensearch-project/opensearch/aws");
const { z } = require("zod");

const OPENSEARCH_ENDPOINT = process.env.OPENSEARCH_ENDPOINT || "https://localhost:9200";
const AWS_REGION = process.env.AWS_REGION || "us-east-1";
const DEFAULT_INDEX = process.env.OPENSEARCH_INDEX || "knowledge";

// OpenSearch client with IAM auth (production) or no auth (local dev)
function createOpenSearchClient() {
  const isLocal = OPENSEARCH_ENDPOINT.includes("localhost") || OPENSEARCH_ENDPOINT.includes("opensearch:");
  if (isLocal) {
    return new Client({
      node: OPENSEARCH_ENDPOINT,
      ssl: { rejectUnauthorized: false },
    });
  }
  return new Client({
    ...AwsSigv4Signer({
      region: AWS_REGION,
      getCredentials: defaultProvider(),
      service: "es",
    }),
    node: OPENSEARCH_ENDPOINT,
  });
}

const osClient = createOpenSearchClient();

// ─── Tool implementations ────────────────────────────────────────────────────

async function searchKnowledge(args) {
  const { query, index, size } = args;
  const targetIndex = index || DEFAULT_INDEX;
  const maxResults = Math.min(size || 10, 50);

  try {
    const result = await osClient.search({
      index: targetIndex,
      body: {
        size: maxResults,
        query: {
          multi_match: {
            query: query,
            fields: ["title^2", "content", "tags"],
            type: "best_fields",
            fuzziness: "AUTO",
          },
        },
        highlight: {
          fields: { content: { fragment_size: 200, number_of_fragments: 2 } },
        },
      },
    });

    const hits = result.body.hits.hits.map((hit) => ({
      id: hit._id,
      index: hit._index,
      score: hit._score,
      title: hit._source.title,
      content: hit._source.content
        ? hit._source.content.substring(0, 500)
        : undefined,
      tags: hit._source.tags,
      highlights: hit.highlight ? hit.highlight.content : undefined,
    }));

    return {
      total: result.body.hits.total.value,
      results: hits,
    };
  } catch (err) {
    if (err.meta && err.meta.statusCode === 404) {
      return { total: 0, results: [], error: "Index not found: " + targetIndex };
    }
    throw err;
  }
}

async function indexDocument(args) {
  const { index, title, content, tags, id, type, source, confidence } = args;
  const targetIndex = index || DEFAULT_INDEX;

  const doc = {
    title: title,
    content: content,
    tags: tags || [],
    type: type || "general",
    source: source || "user",
    validated: false,
    indexed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (confidence !== undefined) doc.confidence = confidence;

  const params = {
    index: targetIndex,
    body: doc,
    refresh: "wait_for",
  };
  if (id) params.id = id;

  const result = await osClient.index(params);
  return {
    id: result.body._id,
    index: result.body._index,
    result: result.body.result,
  };
}

async function getDocument(args) {
  const { index, id } = args;
  const targetIndex = index || DEFAULT_INDEX;

  try {
    const result = await osClient.get({ index: targetIndex, id: id });
    return {
      id: result.body._id,
      index: result.body._index,
      found: result.body.found,
      source: result.body._source,
    };
  } catch (err) {
    if (err.meta && err.meta.statusCode === 404) {
      return { id: id, index: targetIndex, found: false };
    }
    throw err;
  }
}

async function deleteDocument(args) {
  const { index, id } = args;
  const targetIndex = index || DEFAULT_INDEX;

  try {
    const result = await osClient.delete({ index: targetIndex, id: id, refresh: "wait_for" });
    return {
      id: result.body._id,
      index: result.body._index,
      result: result.body.result,
    };
  } catch (err) {
    if (err.meta && err.meta.statusCode === 404) {
      return { id: id, index: targetIndex, result: "not_found" };
    }
    throw err;
  }
}

async function updateDocument(args) {
  const { index, id, fields } = args;
  const targetIndex = index || DEFAULT_INDEX;
  fields.updated_at = new Date().toISOString();

  try {
    const result = await osClient.update({
      index: targetIndex,
      id: id,
      body: { doc: fields },
      refresh: "wait_for",
    });
    return {
      id: result.body._id,
      index: result.body._index,
      result: result.body.result,
    };
  } catch (err) {
    if (err.meta && err.meta.statusCode === 404) {
      return { id: id, index: targetIndex, result: "not_found" };
    }
    throw err;
  }
}

async function listIndices() {
  const result = await osClient.cat.indices({ format: "json" });
  const indices = result.body
    .filter((idx) => !idx.index.startsWith("."))
    .map((idx) => ({
      name: idx.index,
      health: idx.health,
      status: idx.status,
      docs_count: idx["docs.count"],
      store_size: idx["store.size"],
    }));
  return { indices: indices };
}

// ─── MCP Server Setup ────────────────────────────────────────────────────────

function registerTools(server) {
  server.tool(
    "search_knowledge",
    "Search the OpenSearch knowledge base using text queries",
    {
      query: z.string().describe("Search query text"),
      index: z.string().optional().describe("Index name (default: knowledge)"),
      size: z.number().optional().describe("Max results to return (default: 10, max: 50)"),
    },
    async ({ query, index, size }) => {
      if (!query || query.trim() === "") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Query parameter is required" }) }],
        };
      }
      const result = await searchKnowledge({ query: query.trim(), index, size });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "index_document",
    "Index a new document into the OpenSearch knowledge base",
    {
      title: z.string().describe("Document title"),
      content: z.string().describe("Document content"),
      index: z.string().optional().describe("Index name (default: knowledge)"),
      tags: z.array(z.string()).optional().describe("Tags for categorization"),
      id: z.string().optional().describe("Optional document ID (auto-generated if omitted)"),
      type: z.enum(["general", "learning", "user-pattern"]).optional().default("general").describe("Document type"),
      source: z.string().optional().default("user").describe("Document source (user, auto-learned, imported)"),
      confidence: z.number().min(0).max(1).optional().describe("Confidence score (0-1)"),
    },
    async ({ title, content, index, tags, id, type, source, confidence }) => {
      const result = await indexDocument({ title, content, index, tags, id, type, source, confidence });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "get_document",
    "Retrieve a specific document by ID from the knowledge base",
    {
      id: z.string().describe("Document ID"),
      index: z.string().optional().describe("Index name (default: knowledge)"),
    },
    async ({ id, index }) => {
      const result = await getDocument({ id, index });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "delete_document",
    "Delete a document by ID from the knowledge base",
    {
      id: z.string().describe("Document ID to delete"),
      index: z.string().optional().describe("Index name (default: knowledge)"),
    },
    async ({ id, index }) => {
      const result = await deleteDocument({ id, index });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "update_document",
    "Update specific fields of an existing document in the knowledge base",
    {
      id: z.string().describe("Document ID to update"),
      fields: z.record(z.unknown()).describe("Fields to merge into the existing document"),
      index: z.string().optional().describe("Index name (default: knowledge)"),
    },
    async ({ id, fields, index }) => {
      const result = await updateDocument({ id, fields, index });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "list_indices",
    "List all available knowledge base indices",
    {},
    async () => {
      const result = await listIndices();
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

// ─── HTTP Server ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.get("/health", (req, res) => res.json({ status: "ok", service: "knowledge-mcp" }));

async function initMcp() {
  try {
    const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
    const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");

    if (typeof StreamableHTTPServerTransport.createExpressHandler === "function") {
      const mcpServer = new McpServer({ name: "knowledge", version: "1.0.0" });
      registerTools(mcpServer);
      app.use("/mcp", StreamableHTTPServerTransport.createExpressHandler(mcpServer));
      console.log("[mcp] Using StreamableHTTPServerTransport.createExpressHandler");
    } else {
      // Per-request McpServer instances (Lesson #31)
      app.post("/mcp", async (req, res) => {
        try {
          const server = new McpServer({ name: "knowledge", version: "1.0.0" });
          registerTools(server);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } catch (err) {
          console.error("[mcp] Request error:", err.message);
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32603, message: err.message },
              id: req.body?.id || null,
            });
          }
        }
      });
      console.log("[mcp] Using per-request McpServer (Lesson #31 fix)");
    }

    console.log("[mcp] Knowledge MCP server initialized");
  } catch (err) {
    console.error("[mcp] Failed to initialize MCP transport:", err.message);
    process.exit(1);
  }
}

async function ensureIndex() {
  try {
    const exists = await osClient.indices.exists({ index: DEFAULT_INDEX });
    if (exists.body) {
      console.log(`[startup] Index '${DEFAULT_INDEX}' already exists`);
      return;
    }
    await osClient.indices.create({
      index: DEFAULT_INDEX,
      body: {
        mappings: {
          properties: {
            type: { type: "keyword" },
            title: { type: "text" },
            content: { type: "text" },
            tags: { type: "keyword" },
            category: { type: "keyword" },
            source: { type: "keyword" },
            confidence: { type: "float" },
            references: { type: "keyword" },
            validated: { type: "boolean" },
            indexed_at: { type: "date" },
            updated_at: { type: "date" },
          },
        },
      },
    });
    console.log(`[startup] Created index '${DEFAULT_INDEX}' with mappings`);
  } catch (err) {
    // Non-fatal — index may already exist or FGAC may block on first deploy
    console.warn(`[startup] Index creation skipped: ${err.message}`);
  }
}

const PORT = parseInt(process.env.PORT || "8001", 10);

initMcp().then(() => {
  return ensureIndex();
}).then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Knowledge MCP server running on http://0.0.0.0:${PORT}/mcp`);
    console.log(`Health check: http://0.0.0.0:${PORT}/health`);
    console.log("OpenSearch endpoint: " + OPENSEARCH_ENDPOINT);
    console.log("Tools: search_knowledge, index_document, get_document, delete_document, update_document, list_indices");
  });
});
