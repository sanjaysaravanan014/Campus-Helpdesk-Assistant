# Campus Desk

**Campus Desk** is a full-stack multi-agent campus helpdesk assistant for answering student and parent enquiries about **attendance**, **examinations**, **fees**, and **library** rules using official college documents.

It implements an **Enquiry Agent**, **Policy Specialist Agent**, and **Response Reviewer Agent** communicating over **A2A (`tasks/send` JSON-RPC 2.0)**, flags **conflicting circulars**, routes unresolved or exceptional cases to a **Staff Approval Queue**, and integrates with **n8n** to receive enquiries and log outcomes.

---

## Key Capabilities

- **Policy Retrieval Across 4 Domains**: Indexes college handbooks, ordinances, and circulars across **Attendance**, **Examinations**, **Fees**, and **Library** rules, with live circular publishing.
- **Multi-Agent A2A Consultation**:
  - **Enquiry Agent**: Classifies domains, detects exceptional/hardship indicators, and retrieves relevant policy clauses.
  - **Policy Specialist Agent** (`POST /api/a2a/policy-specialist`): Analyzes retrieved documents via Gemini (`gemini-4-hydrogen`), cites exact document/clause IDs, and flags contradictory circulars side-by-side.
  - **Response Reviewer Agent** (`POST /api/a2a/response-reviewer`): Audits citation grounding and conflict transparency, enforcing staff approval whenever conflicts, exceptions, or unresolved gaps exist.
- **Staff Approval Gate**: Human-in-the-loop review queue allowing staff to choose precedent circulars, edit final replies, record justification notes, and dispatch decisions.
- **n8n Workflow Integration**:
  - Inbound webhook (`POST /api/n8n/webhook/enquiry`) for email, portal, or bot triggers.
  - Outbound outcome logging to an external n8n webhook URL and an immutable local execution ledger.
  - Ready-to-import n8n workflow template at [`n8n/campus-helpdesk-n8n-workflow.json`](./n8n/campus-helpdesk-n8n-workflow.json).

---

## Project Structure

```text
├── .github/workflows/ci.yml              # GitHub Actions CI (lint & build)
├── n8n/campus-helpdesk-n8n-workflow.json # Importable n8n workflow template
├── server/
│   ├── agents/
│   │   ├── a2aAgents.ts                  # Enquiry, Policy Specialist, Response Reviewer + A2A cards
│   │   ├── geminiClient.ts               # Server-side @google/genai client
│   │   └── retriever.ts                  # Policy clause retriever & exception detector
│   ├── data/documents.ts                 # Official handbooks, ordinances & conflicting circulars
│   ├── n8n/n8nService.ts                 # n8n outcome logger, SSRF check & workflow generator
│   └── store.ts                          # Persistent JSON store
├── src/
│   ├── components/
│   │   ├── CaseDetailPanel.tsx           # Conflict comparison, A2A trace & staff approval form
│   │   ├── N8nPipelineView.tsx           # n8n webhook settings, simulator & execution ledger
│   │   ├── NewEnquiryModal.tsx           # Enquiry composer with test scenarios
│   │   └── PolicyRepositoryView.tsx      # College document & circular browser
│   ├── App.tsx                           # Main workspace shell
│   ├── index.css                         # Tailwind CSS v4 styles
│   ├── main.tsx                          # React entry point
│   └── types.ts                          # Shared TypeScript interfaces
├── server.ts                             # Express + Vite full-stack server
├── .env.example                          # Environment variable template
├── index.html
├── package.json
├── tsconfig.json
└── vite.config.ts
```

---

## Local Setup

### Prerequisites

- **Node.js 22+**
- A **Gemini API key** (`GEMINI_API_KEY`)

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env` and add your Gemini API key:

```bash
cp .env.example .env
```

```env
GEMINI_API_KEY="your_gemini_api_key_here"
APP_URL="http://localhost:3000"
N8N_OUTCOME_WEBHOOK_URL=""
N8N_WEBHOOK_SHARED_SECRET=""
```

### 3. Run in Development

```bash
npm run dev
```

Open `http://localhost:3000`.

### 4. Production Build & Start

```bash
npm run build
NODE_ENV=production npm start
```

---

## API & A2A Endpoints

| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| `GET` | `/.well-known/agent.json` | Root Enquiry Agent A2A Card |
| `GET` | `/api/a2a/policy-specialist/.well-known/agent.json` | Policy Specialist A2A Card |
| `GET` | `/api/a2a/response-reviewer/.well-known/agent.json` | Response Reviewer A2A Card |
| `POST` | `/api/a2a/policy-specialist` | A2A JSON-RPC `tasks/send` consultation |
| `POST` | `/api/a2a/response-reviewer` | A2A JSON-RPC `tasks/send` grounding audit |
| `GET` / `POST` | `/api/enquiries` | List enquiries or submit a new enquiry |
| `POST` | `/api/enquiries/:id/staff-review` | Submit staff approval/exception/rejection decision |
| `GET` / `POST` | `/api/documents` | Browse college documents or publish a new circular |
| `POST` | `/api/n8n/webhook/enquiry` | Receive enquiries from n8n workflows |
| `GET` | `/api/n8n/workflow-template` | Download importable n8n workflow JSON |

---

## License

MIT — see [`LICENSE`](./LICENSE).
