// The pure rules of the Projects page (/p/<project>/projects): the GraphQL questions it may ask GitHub (fixed text; user input only
// ever travels as `gh api graphql -f/-F` variables, never inside the query), how an answer becomes a project, a board and its cards,
// how a failure is named, and what a write request must look like. No I/O here; tests/projects.test.mjs drives it with
// recorded-style fixtures. server/projects/projects.mjs does the calling through the shared gh helpers, cache and budget.

export const MAX_ITEMS = 500;
export const PAGE_SIZE = 100;
export const FIX_SCOPE = "gh auth refresh -s project,read:project";
export const LIMITS = { title: 256, q: 120 };

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const COLORS = new Set(["GRAY", "BLUE", "GREEN", "YELLOW", "ORANGE", "RED", "PINK", "PURPLE"]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A GitHub node id (or a project/field/option id): letters, digits, "_" and "-" only. */
export const isId = (s) => typeof s === "string" && ID.test(s);
export const isRepo = (s) => typeof s === "string" && REPO.test(s);

// ---- the questions (fixed text) -------------------------------------------------------------------------------------------------

const BASE = "id number title shortDescription closed url updatedAt";
const PROJECT = `${BASE} items{totalCount}`;

/** The repo, its owner and the projects linked to the repo and owned by its owner. One call. */
export const Q_LIST = `query($o:String!,$n:String!){ repository(owner:$o,name:$n){ id nameWithOwner
  projectsV2(first:30,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${PROJECT}}}
  owner{ __typename id login
    ... on Organization{ projectsV2(first:30,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${PROJECT}}} }
    ... on User{ projectsV2(first:30,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${PROJECT}}} } } } }`;

const COMMON = "... on ProjectV2FieldCommon{id name}";
const PEOPLE = "assignees(first:5){nodes{login avatarUrl}}";
const LABELS = "labels(first:8){nodes{name color}}";

/** One project: its fields (single-select options with colors) and one page of its items with each item's content and field values. */
export const Q_PROJECT = `query($id:ID!,$after:String){ node(id:$id){ ... on ProjectV2{ ${BASE}
  fields(first:50){nodes{ __typename ... on ProjectV2FieldCommon{id name dataType} ... on ProjectV2SingleSelectField{options{id name color description}} }}
  items(first:${PAGE_SIZE},after:$after){ totalCount pageInfo{hasNextPage endCursor} nodes{ id type
    content{ __typename
      ... on Issue{ number title state url repository{nameWithOwner} ${PEOPLE} ${LABELS} closedByPullRequestsReferences(first:3,includeClosedPrs:true){nodes{number url state}} }
      ... on PullRequest{ number title state url isDraft repository{nameWithOwner} ${PEOPLE} ${LABELS} }
      ... on DraftIssue{ title ${PEOPLE} } }
    fieldValues(first:20){nodes{ __typename
      ... on ProjectV2ItemFieldSingleSelectValue{ optionId name field{${COMMON}} }
      ... on ProjectV2ItemFieldTextValue{ text field{${COMMON}} }
      ... on ProjectV2ItemFieldNumberValue{ number field{${COMMON}} }
      ... on ProjectV2ItemFieldDateValue{ date field{${COMMON}} }
      ... on ProjectV2ItemFieldIterationValue{ title field{${COMMON}} } }} } } } } }`;

/** Open issues and PRs of the repo matching free text (for "Add item"). The search string is a variable. */
export const Q_SEARCH = `query($q:String!){ search(query:$q,type:ISSUE,first:15){ nodes{ __typename
  ... on Issue{ id number title state } ... on PullRequest{ id number title state isDraft } } } }`;

/** The node id of one issue or PR of THIS repo by number (so an item of another repo can never be added). */
export const Q_NODE = `query($o:String!,$n:String!,$num:Int!){ repository(owner:$o,name:$n){ issueOrPullRequest(number:$num){ __typename ... on Issue{ id } ... on PullRequest{ id } } } }`;

export const M_CREATE = `mutation($owner:ID!,$title:String!){ createProjectV2(input:{ownerId:$owner,title:$title}){ projectV2{ ${PROJECT} } } }`;
export const M_LINK = `mutation($project:ID!,$repo:ID!){ linkProjectV2ToRepository(input:{projectId:$project,repositoryId:$repo}){ repository{ id } } }`;
export const M_MOVE = `mutation($project:ID!,$item:ID!,$field:ID!,$option:String!){ updateProjectV2ItemFieldValue(input:{projectId:$project,itemId:$item,fieldId:$field,value:{singleSelectOptionId:$option}}){ projectV2Item{ id } } }`;
export const M_ADD = `mutation($project:ID!,$content:ID!){ addProjectV2ItemById(input:{projectId:$project,contentId:$content}){ item{ id } } }`;
export const M_DRAFT = `mutation($project:ID!,$title:String!){ addProjectV2DraftIssue(input:{projectId:$project,title:$title}){ projectItem{ id } } }`;

/** The `gh api graphql` argument array: the query text and every variable as -f (strings) or -F (a validated Int). */
export function gqlArgs(query, vars = {}, ints = {}) {
  const a = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) a.push("-f", `${k}=${v}`);
  for (const [k, v] of Object.entries(ints)) a.push("-F", `${k}=${Number(v)}`);
  return a;
}

// ---- failures -------------------------------------------------------------------------------------------------------------------

/**
 * Why a `gh api graphql` call failed -> { code, text, fix? }. `err` is gh's stderr, `out` what it printed (GraphQL errors arrive as
 * JSON on stdout with an exit code of 1). A missing token scope is code "scope" with the exact command that fixes it.
 */
export function failure(err, out = "") {
  let msg = "";
  let types = "";
  try {
    const j = JSON.parse(String(out));
    const es = Array.isArray(j?.errors) ? j.errors : [];
    msg = es.map((e) => String(e?.message || "")).filter(Boolean).join("; ");
    types = es.map((e) => String(e?.type || "")).join(" ");
    if (!msg && j?.message) msg = String(j.message);
  } catch { /* not JSON */ }
  const all = `${err} ${msg} ${types}`;
  let code = "failed";
  if (/INSUFFICIENT_SCOPES|read:project|missing required scopes|required scopes|requires.*scope/i.test(all)) code = "scope";
  else if (/ENOENT|not recognized|cannot find the (file|path)|spawn .* (failed|ENOENT)/i.test(all)) code = "nogh";
  else if (/rate limit|RATE_LIMIT|abuse|secondary rate/i.test(all)) code = "ratelimit";
  else if (/HTTP 401|auth login|not logged|bad credentials/i.test(all)) code = "auth";
  else if (/NOT_FOUND|Could not resolve to|HTTP 404/i.test(all)) code = "notfound";
  else if (/FORBIDDEN|HTTP 403|not accessible|Resource not accessible|must have .* (access|permission)/i.test(all)) code = "forbidden";
  else if (/UNPROCESSABLE|VALIDATION|HTTP 422|already exists|is invalid/i.test(all)) code = "invalid";
  else if (/resolve host|no such host|ENOTFOUND|network|timeout|timed out|ECONN/i.test(all)) code = "network";
  const text = (msg || String(err).trim().split(/\r?\n/).filter(Boolean).pop() || "GitHub did not answer").slice(0, 300);
  return code === "scope" ? { code, text, fix: FIX_SCOPE } : { code, text };
}

/** The HTTP status a write failure is answered with. */
export const statusOf = (code) => ({ scope: 403, forbidden: 403, auth: 403, invalid: 422, notfound: 404, ratelimit: 429, budget: 429 })[code] || 502;

// ---- answers -> shapes ----------------------------------------------------------------------------------------------------------

const str = (x, n = 300) => (typeof x === "string" ? x.slice(0, n) : "");
const nodes = (x) => (Array.isArray(x?.nodes) ? x.nodes.filter(Boolean) : []);

/** One project row: title, description, open/closed, item count and whether it is linked to the repo. */
export function mapProject(p, linked = false) {
  return { id: str(p.id, 100), number: Number(p.number) || 0, title: str(p.title, LIMITS.title), description: str(p.shortDescription, 300), closed: !!p.closed, url: str(p.url, 300), updated: p.updatedAt || null, items: Number(p.items?.totalCount) || 0, linked };
}

/** The list answer: the repo and owner facts the writes need, and the linked projects first, then the owner's other projects. */
export function buildList(d) {
  const r = d?.repository;
  if (!r) return null;
  const linked = nodes(r.projectsV2).filter((p) => isId(p.id));
  const ids = new Set(linked.map((p) => p.id));
  const others = nodes(r.owner?.projectsV2).filter((p) => isId(p.id) && !ids.has(p.id));
  return {
    meta: { repoId: str(r.id, 100), ownerId: str(r.owner?.id, 100), ownerType: str(r.owner?.__typename, 20), ownerLogin: str(r.owner?.login, 80) },
    projects: [...linked.map((p) => mapProject(p, true)), ...others.map((p) => mapProject(p, false))],
  };
}

const person = (u) => ({ login: str(u.login, 60), avatar: /^https:\/\//.test(u.avatarUrl || "") ? u.avatarUrl : null });
const color = (c) => (COLORS.has(c) ? c : "GRAY");

/** A field: its id, name and type; a single-select one also carries its options. */
export function mapField(f) {
  const out = { id: str(f.id, 100), name: str(f.name, 100), type: str(f.dataType, 30) || "TEXT" };
  if (Array.isArray(f.options)) out.options = f.options.map((o) => ({ id: str(o.id, 100), name: str(o.name, 100), color: color(o.color), description: str(o.description, 200) }));
  return out;
}

/** One value of an item's field as { kind, text, optionId? } (kind: select, text, number, date, iteration). */
function mapValue(v) {
  switch (v.__typename) {
    case "ProjectV2ItemFieldSingleSelectValue": return { kind: "select", text: str(v.name, 100), optionId: str(v.optionId, 100) };
    case "ProjectV2ItemFieldTextValue": return { kind: "text", text: str(v.text, 300) };
    case "ProjectV2ItemFieldNumberValue": return { kind: "number", text: String(v.number ?? "") };
    case "ProjectV2ItemFieldDateValue": return { kind: "date", text: str(v.date, 20) };
    case "ProjectV2ItemFieldIterationValue": return { kind: "iteration", text: str(v.title, 100) };
    default: return null;
  }
}

/** One card: the content (issue, PR or draft), its people, labels and linked PRs, and its value in every field. */
export function mapItem(it) {
  const c = it.content || {};
  const type = it.type === "ISSUE" || it.type === "PULL_REQUEST" || it.type === "DRAFT_ISSUE" ? it.type : "REDACTED";
  const st = String(c.state || "");
  const state = type === "DRAFT_ISSUE" ? "draft" : type === "PULL_REQUEST" ? (c.isDraft && st === "OPEN" ? "draft" : st.toLowerCase() || null) : st.toLowerCase() || null;
  const values = {};
  for (const v of nodes(it.fieldValues)) {
    const m = mapValue(v);
    if (m && isId(v.field?.id)) values[v.field.id] = m;
  }
  return {
    id: str(it.id, 100), type, number: Number(c.number) || null, title: type === "REDACTED" ? "" : str(c.title, LIMITS.title), state,
    url: str(c.url, 300) || null, repo: str(c.repository?.nameWithOwner, 140) || null,
    assignees: nodes(c.assignees).map(person),
    labels: nodes(c.labels).map((l) => ({ name: str(l.name, 60), color: /^[0-9a-f]{6}$/i.test(l.color || "") ? l.color : "888888" })),
    linked: nodes(c.closedByPullRequestsReferences).map((p) => ({ number: Number(p.number) || 0, url: str(p.url, 300), state: str(p.state, 10).toLowerCase() })),
    values,
  };
}

/** The board answer from the project node of page one and the item nodes of every page. */
export function buildProject(node, itemNodes, truncated) {
  if (!node || !isId(node.id)) return null;
  return {
    project: mapProject(node, true),
    fields: nodes(node.fields).filter((f) => isId(f.id)).map(mapField),
    items: itemNodes.filter((i) => isId(i.id)).map(mapItem),
    total: Number(node.items?.totalCount) || itemNodes.length,
    truncated: !!truncated,
  };
}

/** The "Add item" candidates from a search answer. */
export function mapCandidates(d) {
  return nodes(d?.search).filter((n) => n.number && (n.__typename === "Issue" || n.__typename === "PullRequest")).map((n) => ({ number: n.number, title: str(n.title, LIMITS.title), state: str(n.state, 10).toLowerCase(), isPr: n.__typename === "PullRequest" }));
}

// ---- requests -------------------------------------------------------------------------------------------------------------------

/** Free text only: "key:value" words are dropped, so the search can never leave the project's repository. */
export function cleanQuery(q) {
  // eslint-disable-next-line no-control-regex
  return String(q ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").split(/\s+/).filter((w) => w && !/^-?[A-Za-z_]+:/.test(w)).join(" ").slice(0, LIMITS.q);
}
/** The search string of the candidates: this repo only, open items, the free text. */
export const candidateQuery = (repo, q) => `repo:${repo} is:open ${cleanQuery(q)}`.trim();

const title = (t) => {
  const s = typeof t === "string" ? t.trim() : "";
  return !s ? "title-required" : s.length > LIMITS.title ? "title-too-long" : CONTROL.test(s) ? "bad-title" : null;
};

/** {title} of a new project -> { ok, value } | { ok: false, error }. */
export function validateCreate(b) {
  if (!b || typeof b !== "object") return { ok: false, error: "bad-body" };
  const e = title(b.title);
  return e ? { ok: false, error: e } : { ok: true, value: { title: b.title.trim() } };
}
/** {itemId, fieldId, optionId} of a move. */
export function validateMove(b) {
  if (!b || typeof b !== "object") return { ok: false, error: "bad-body" };
  for (const k of ["itemId", "fieldId", "optionId"]) if (!isId(b[k])) return { ok: false, error: "bad-id" };
  return { ok: true, value: { itemId: b.itemId, fieldId: b.fieldId, optionId: b.optionId } };
}
/** {number} of an existing issue/PR of this repo, or {title} of a draft. */
export function validateAdd(b) {
  if (!b || typeof b !== "object") return { ok: false, error: "bad-body" };
  if (b.number !== undefined) return Number.isInteger(b.number) && b.number > 0 && b.number < 1e9 ? { ok: true, value: { number: b.number } } : { ok: false, error: "bad-number" };
  const e = title(b.title);
  return e ? { ok: false, error: e } : { ok: true, value: { title: b.title.trim() } };
}
