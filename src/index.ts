import express, { Request, Response } from "express";

const app = express();
app.use(express.json());

// ---- In-memory storage ----
interface DocumentVersion {
  version: number;
  title: string;
  content: string;
  tags: string[];
  updatedAt: string;
}

interface Document {
  id: string;
  title: string;
  content: string;
  tags: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
  history: DocumentVersion[];
}

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  citations?: Citation[];
}

interface Conversation {
  id: string;
  name: string;
  messages: Message[];
  createdAt: string;
}

interface Citation {
  rank: number;
  documentId: string;
  score: number;
  snippet: string;
}

interface SearchResult {
  documentId: string;
  title: string;
  version: number;
  score: number;
  snippet: string;
}

const documents = new Map<string, Document>();
const conversations = new Map<string, Conversation>();

let docCounter = 0;
let convCounter = 0;
let msgCounter = 0;

function newId(prefix: string, counter: number): string {
  return `${prefix}_${counter}`;
}

// ---- Retrieval Logic ----

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) || []);
}

function dedupePreserveOrder(tokens: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const t of tokens) {
    if (!seen.has(t)) {
      seen.add(t);
      result.push(t);
    }
  }
  return result;
}

function getSnippet(content: string, queryTokens: string[]): string {
  // Split by newlines or sentence boundaries
  const segments = content.split(/\n|(?<=\.)\s+|(?<=[!?])/);
  const tokenSet = new Set(queryTokens);

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const segTokens = tokenize(trimmed);
    if (segTokens.some(t => tokenSet.has(t))) {
      return trimmed.slice(0, 160).trim();
    }
  }

  return content.slice(0, 160).trim();
}


function search(
  query: string,
  topK: number,
  tag: string | undefined
): { results: SearchResult[]; queryTokens: string[] } | { error: string } {
  const rawTokens = tokenize(query);
  const queryTokens = dedupePreserveOrder(rawTokens);

  if (queryTokens.length === 0) {
    return { error: "Query produces no tokens" };
  }

  const lowerQuery = query.toLowerCase();

  let candidates = Array.from(documents.values());

  if (typeof tag === "string") {
    candidates = candidates.filter(doc => doc.tags.includes(tag));
  }

  const scored: Array<{ doc: Document; score: number }> = [];

  for (const doc of candidates) {
    const titleTokenSet = new Set(tokenize(doc.title));
    const contentTokenSet = new Set(tokenize(doc.content));

    let titleHits = 0;
    for (const token of queryTokens) {
      if (titleTokenSet.has(token)) titleHits++;
    }

    let contentHits = 0;
    for (const token of queryTokens) {
      if (contentTokenSet.has(token)) contentHits++;
    }

    let score = 3 * titleHits + 1 * contentHits;

    if (doc.title.toLowerCase().includes(lowerQuery)) score += 2;
    if (doc.content.toLowerCase().includes(lowerQuery)) score += 5;

    if (score > 0) {
      scored.push({ doc, score });
    }
  }

  // Sort: score desc, createdAt asc, documentId asc
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const tA = new Date(a.doc.createdAt).getTime();
    const tB = new Date(b.doc.createdAt).getTime();
    if (tA !== tB) return tA - tB;
    return a.doc.id.localeCompare(b.doc.id);
  });

  const top = scored.slice(0, topK);

  const results: SearchResult[] = top.map(({ doc, score }) => ({
    documentId: doc.id,
    title: doc.title,
    version: doc.version,
    score,
    snippet: getSnippet(doc.content, queryTokens),
  }));

  return { results, queryTokens };
}

function buildAnswer(results: SearchResult[]): { answer: string; citations: Citation[] } {
  if (results.length === 0) {
    return { answer: "No relevant context found.", citations: [] };
  }

  const citations: Citation[] = results.map((r, i) => ({
    rank: i + 1,
    documentId: r.documentId,
    score: r.score,
    snippet: r.snippet,
  }));

  const lines = citations.map(c => `[${c.rank}] ${c.snippet}`);
  const answer = `Relevant context:\n${lines.join("\n")}`;

  return { answer, citations };
}

// ---- Routes ----

// Health
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

// POST /api/documents
app.post("/api/documents", (req: Request, res: Response) => {
  const { title, content, tags } = req.body;

  if (!title || typeof title !== "string" || title.trim() === "") {
    return res.status(400).json({ error: "title is required and must be a non-empty string" });
  }
  if (!content || typeof content !== "string" || content.trim() === "") {
    return res.status(400).json({ error: "content is required and must be a non-empty string" });
  }
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.some(t => typeof t !== "string" || t.trim() === "")) {
      return res.status(400).json({ error: "tags must be an array of non-empty strings" });
    }
  }

  docCounter++;
  const id = newId("doc", docCounter);
  const now = new Date().toISOString();

  const doc: Document = {
    id,
    title,
    content,
    tags: tags || [],
    version: 1,
    createdAt: now,
    updatedAt: now,
    history: [{ version: 1, title, content, tags: tags || [], updatedAt: now }],
  };

  documents.set(id, doc);

  const { history: _, ...docOut } = doc;
  return res.status(201).json(docOut);
});

// GET /api/documents/:id
app.get("/api/documents/:id", (req: Request, res: Response) => {
  const doc = documents.get(req.params.id as string);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  const { history: _, ...docOut } = doc;
  return res.json(docOut);
});

// GET /api/documents/:id/history
app.get("/api/documents/:id/history", (req: Request, res: Response) => {
  const doc = documents.get(req.params.id as string);
  if (!doc) return res.status(404).json({ error: "Document not found" });
  const versions = [...doc.history].sort((a, b) => a.version - b.version);
  return res.json({ versions });
});

// PUT /api/documents/:id
app.put("/api/documents/:id", (req: Request, res: Response) => {
  const doc = documents.get(req.params.id as string);
  if (!doc) return res.status(404).json({ error: "Document not found" });

  const { title, content, tags } = req.body;

  if (!title || typeof title !== "string" || title.trim() === "") {
    return res.status(400).json({ error: "title is required and must be a non-empty string" });
  }
  if (!content || typeof content !== "string" || content.trim() === "") {
    return res.status(400).json({ error: "content is required and must be a non-empty string" });
  }
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.some(t => typeof t !== "string" || t.trim() === "")) {
      return res.status(400).json({ error: "tags must be an array of non-empty strings" });
    }
  }

  const now = new Date().toISOString();
  doc.title = title;
  doc.content = content;
  doc.tags = tags || [];
  doc.version += 1;
  doc.updatedAt = now;
  doc.history.push({ version: doc.version, title, content, tags: doc.tags, updatedAt: now });

  const { history: _, ...docOut } = doc;
  return res.json(docOut);
});

// POST /api/search
app.post("/api/search", (req: Request, res: Response) => {
  const { query, topK: rawTopK, tag } = req.body;

  if (!query || typeof query !== "string" || query.trim() === "") {
    return res.status(400).json({ error: "query is required and must be a non-empty string" });
  }

  let topK = rawTopK === undefined ? 3 : rawTopK;
  if (!Number.isInteger(topK) || topK < 1 || topK > 10) {
    return res.status(400).json({ error: "topK must be an integer from 1 to 10" });
  }

  const result = search(query, topK, tag);
  if ("error" in result) {
    return res.status(400).json({ error: result.error });
  }

  return res.json({ results: result.results });
});

// POST /api/answers
app.post("/api/answers", (req: Request, res: Response) => {
  const { query, topK: rawTopK, tag } = req.body;

  if (!query || typeof query !== "string" || query.trim() === "") {
    return res.status(400).json({ error: "query is required and must be a non-empty string" });
  }

  let topK = rawTopK === undefined ? 3 : rawTopK;
  if (!Number.isInteger(topK) || topK < 1 || topK > 10) {
    return res.status(400).json({ error: "topK must be an integer from 1 to 10" });
  }

  const result = search(query, topK, tag);
  if ("error" in result) {
    return res.status(400).json({ error: result.error });
  }

  const { answer, citations } = buildAnswer(result.results);
  return res.json({ answer, citations });
});

// POST /api/conversations
app.post("/api/conversations", (req: Request, res: Response) => {
  const { name } = req.body;
  if (!name || typeof name !== "string" || name.trim() === "") {
    return res.status(400).json({ error: "name is required and must be a non-empty string" });
  }

  convCounter++;
  const id = newId("conv", convCounter);
  const now = new Date().toISOString();

  const conv: Conversation = {
    id,
    name,
    messages: [],
    createdAt: now,
  };

  conversations.set(id, conv);
  return res.status(201).json({ id: conv.id, name: conv.name, messages: conv.messages });
});

// POST /api/conversations/:id/messages
app.post("/api/conversations/:id/messages", (req: Request, res: Response) => {
  const conv = conversations.get(req.params.id as string);
  if (!conv) return res.status(404).json({ error: "Conversation not found" });

  const { query, topK: rawTopK, tag } = req.body;

  if (!query || typeof query !== "string" || query.trim() === "") {
    return res.status(400).json({ error: "query is required and must be a non-empty string" });
  }

  let topK = rawTopK === undefined ? 3 : rawTopK;
  if (!Number.isInteger(topK) || topK < 1 || topK > 10) {
    return res.status(400).json({ error: "topK must be an integer from 1 to 10" });
  }

  const result = search(query, topK, tag);
  if ("error" in result) {
    return res.status(400).json({ error: result.error });
  }

  const { answer, citations } = buildAnswer(result.results);

  const now1 = new Date().toISOString();
  msgCounter++;
  const userMsg: Message = {
    id: newId("msg", msgCounter),
    role: "user",
    content: query,
    createdAt: now1,
  };

  const now2 = new Date().toISOString();
  msgCounter++;
  const assistantMsg: Message = {
    id: newId("msg", msgCounter),
    role: "assistant",
    content: answer,
    createdAt: now2,
    citations,
  };

  conv.messages.push(userMsg, assistantMsg);

  return res.status(201).json({
    userMessage: { id: userMsg.id, role: userMsg.role, content: userMsg.content, createdAt: userMsg.createdAt },
    assistantMessage: { id: assistantMsg.id, role: assistantMsg.role, content: assistantMsg.content, createdAt: assistantMsg.createdAt, citations: assistantMsg.citations },
    citations,
  });
});

// GET /api/conversations/:id
app.get("/api/conversations/:id", (req: Request, res: Response) => {
  const conv = conversations.get(req.params.id as string);
  if (!conv) return res.status(404).json({ error: "Conversation not found" });

  const messages = conv.messages.map(m => {
    const base = { id: m.id, role: m.role, content: m.content, createdAt: m.createdAt };
    if (m.citations) return { ...base, citations: m.citations };
    return base;
  });

  return res.json({ id: conv.id, name: conv.name, messages });
});

app.listen(3000, () => {
  console.log("Server running on port 3000");
});
