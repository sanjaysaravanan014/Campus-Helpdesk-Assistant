import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import type {
  EnquiryCase,
  PolicyDocument,
  PolicyDomain,
} from './src/types.ts';
import type { A2ATaskRequest } from './server/agents/a2aAgents.ts';
import {
  getReviewerAgentCard,
  getRootAgentCard,
  getSpecialistAgentCard,
  orchestrateEnquiryViaA2A,
  runPolicySpecialistAgent,
  runResponseReviewerAgent,
} from './server/agents/a2aAgents.ts';
import {
  buildExportableN8nWorkflowJson,
  logOutcomeToN8n,
  validateOutboundWebhookUrl,
} from './server/n8n/n8nService.ts';
import { store } from './server/store.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const VALID_DOMAINS: PolicyDomain[] = ['attendance', 'examinations', 'fees', 'library'];

function getRequestBaseUrl(req: express.Request): string {
  const configured = process.env.APP_URL;
  if (configured && configured !== 'MY_APP_URL') {
    return configured.replace(/\/$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function getInternalBaseUrl(): string {
  return `http://127.0.0.1:${PORT}`;
}

function cleanStr(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'campus-desk' });
  });

  // ================= A2A AGENT CARDS (DISCOVERY) =================
  app.get('/.well-known/agent.json', (req, res) => {
    res.json(getRootAgentCard(getRequestBaseUrl(req)));
  });

  app.get('/api/a2a/policy-specialist/.well-known/agent.json', (req, res) => {
    res.json(getSpecialistAgentCard(getRequestBaseUrl(req)));
  });

  app.get('/api/a2a/response-reviewer/.well-known/agent.json', (req, res) => {
    res.json(getReviewerAgentCard(getRequestBaseUrl(req)));
  });

  // ================= A2A JSON-RPC AGENT ENDPOINTS =================
  app.post('/api/a2a/policy-specialist', async (req, res) => {
    try {
      const rpc = req.body as A2ATaskRequest;
      if (!rpc || rpc.jsonrpc !== '2.0' || rpc.method !== 'tasks/send' || !rpc.params) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id: rpc?.id ?? null,
          error: { code: -32600, message: 'Invalid A2A tasks/send JSON-RPC request.' },
        });
      }

      const question = rpc.params.message?.parts?.[0]?.text || '';
      const metadata = rpc.params.metadata || {};
      const retrievedDocIds = Array.isArray(metadata.retrievedDocIds)
        ? (metadata.retrievedDocIds as string[])
        : [];
      const domains: PolicyDomain[] = Array.isArray(metadata.domains)
        ? (metadata.domains.filter((d): d is PolicyDomain =>
            VALID_DOMAINS.includes(d as PolicyDomain)
          ))
        : ['attendance'];
      const studentProgram =
        typeof metadata.studentProgram === 'string'
          ? metadata.studentProgram
          : 'Undergraduate';
      const isExceptional = Boolean(metadata.isExceptional);
      const exceptionalReason =
        typeof metadata.exceptionalReason === 'string'
          ? metadata.exceptionalReason
          : undefined;

      const allDocs = store.getDocuments();
      const retrievedDocs = allDocs.filter((d) => retrievedDocIds.includes(d.id));

      const result = await runPolicySpecialistAgent({
        question,
        studentProgram,
        domains,
        retrievedDocs,
        isExceptional,
        exceptionalReason,
      });

      return res.json({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          id: rpc.params.id,
          sessionId: rpc.params.sessionId,
          status: {
            state: result.specialistAnalysis.requiresSpecialistEscalation
              ? 'input-required'
              : 'completed',
          },
          artifacts: result,
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Policy Specialist Agent error.';
      return res.status(500).json({
        jsonrpc: '2.0',
        id: req.body?.id ?? null,
        error: { code: -32000, message: msg },
      });
    }
  });

  app.post('/api/a2a/response-reviewer', async (req, res) => {
    try {
      const rpc = req.body as A2ATaskRequest;
      if (!rpc || rpc.jsonrpc !== '2.0' || rpc.method !== 'tasks/send' || !rpc.params) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id: rpc?.id ?? null,
          error: { code: -32600, message: 'Invalid A2A tasks/send JSON-RPC request.' },
        });
      }

      const metadata = rpc.params.metadata || {};
      const question = typeof metadata.question === 'string' ? metadata.question : '';
      const retrievedDocIds = Array.isArray(metadata.retrievedDocIds)
        ? (metadata.retrievedDocIds as string[])
        : [];
      const specialistAnalysis = metadata.specialistAnalysis as Parameters<
        typeof runResponseReviewerAgent
      >[0]['specialistAnalysis'];
      const conflictsFlagged = Array.isArray(metadata.conflictsFlagged)
        ? (metadata.conflictsFlagged as Parameters<
            typeof runResponseReviewerAgent
          >[0]['conflictsFlagged'])
        : [];
      const isExceptional = Boolean(metadata.isExceptional);
      const exceptionalReason =
        typeof metadata.exceptionalReason === 'string'
          ? metadata.exceptionalReason
          : undefined;

      const allDocs = store.getDocuments();
      const retrievedDocs = allDocs.filter((d) => retrievedDocIds.includes(d.id));

      const reviewerAssessment = await runResponseReviewerAgent({
        question,
        retrievedDocs,
        specialistAnalysis,
        conflictsFlagged,
        isExceptional,
        exceptionalReason,
      });

      return res.json({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          id: rpc.params.id,
          sessionId: rpc.params.sessionId,
          status: {
            state:
              reviewerAssessment.recommendedStatus === 'pending_staff_approval'
                ? 'input-required'
                : 'completed',
          },
          artifacts: { reviewerAssessment },
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Response Reviewer Agent error.';
      return res.status(500).json({
        jsonrpc: '2.0',
        id: req.body?.id ?? null,
        error: { code: -32000, message: msg },
      });
    }
  });

  // ================= COLLEGE DOCUMENTS & CIRCULARS =================
  app.get('/api/documents', (_req, res) => {
    res.json({ documents: store.getDocuments() });
  });

  app.post('/api/documents', (req, res) => {
    const title = cleanStr(req.body?.title, 180);
    const domain = req.body?.domain as PolicyDomain;
    const docType = req.body?.docType as PolicyDocument['docType'];
    const issuedBy = cleanStr(req.body?.issuedBy, 120) || 'Office of Academic Affairs';
    const summary = cleanStr(req.body?.summary, 400);
    const clauseHeading = cleanStr(req.body?.clauseHeading, 120) || 'Operative Provision';
    const clauseText = cleanStr(req.body?.clauseText, 1200);
    const conflictsWith = cleanStr(req.body?.conflictsWith, 60);

    if (!title || !VALID_DOMAINS.includes(domain) || !clauseText) {
      return res.status(400).json({
        error: 'Title, valid policy domain, and operative clause text are required.',
      });
    }

    const prefix = docType === 'ordinance' ? 'ORD' : docType === 'handbook' ? 'DOC' : 'CIR';
    const domCode = domain.slice(0, 3).toUpperCase();
    const id = `${prefix}-${domCode}-2026-${Math.floor(10 + Math.random() * 89)}`;

    const newDoc: PolicyDocument = {
      id,
      title,
      domain,
      docType: docType === 'handbook' || docType === 'ordinance' ? docType : 'circular',
      issuedBy,
      effectiveDate: new Date().toISOString().slice(0, 10),
      version: id,
      summary: summary || clauseText.slice(0, 140),
      clauses: [
        {
          code: `${id}-A`,
          heading: clauseHeading,
          text: clauseText,
        },
      ],
      supersedesOrConflictsWith: conflictsWith ? [conflictsWith] : undefined,
      status: conflictsWith ? 'conflicting' : 'active',
    };

    const created = store.addDocument(newDoc);
    return res.status(201).json({ document: created });
  });

  app.patch('/api/documents/:id/status', (req, res) => {
    const status = req.body?.status;
    if (status !== 'active' && status !== 'conflicting' && status !== 'superseded') {
      return res.status(400).json({ error: 'Invalid document status.' });
    }
    const updated = store.updateDocumentStatus(req.params.id, status);
    if (!updated) {
      return res.status(404).json({ error: 'Document not found.' });
    }
    return res.json({ document: updated });
  });

  // ================= ENQUIRIES & MULTI-AGENT PIPELINE =================
  app.get('/api/enquiries', (_req, res) => {
    res.json({ enquiries: store.getEnquiries() });
  });

  app.post('/api/enquiries', async (req, res) => {
    try {
      const studentName = cleanStr(req.body?.studentName, 100);
      const studentId = cleanStr(req.body?.studentId, 40) || 'NB26-GEN-001';
      const program = cleanStr(req.body?.program, 100) || 'B.Tech General';
      const question = cleanStr(req.body?.question, 2000);
      const channel =
        req.body?.channel === 'Email Intake' ||
        req.body?.channel === 'Telegram Bot' ||
        req.body?.channel === 'Campus Form'
          ? req.body.channel
          : 'Web Portal';

      if (!studentName || question.length < 8) {
        return res.status(400).json({
          error: 'Please enter a student name and a policy question (at least 8 characters).',
        });
      }

      const enquiryCase = await orchestrateEnquiryViaA2A({
        studentName,
        studentId,
        program,
        channel,
        question,
        source: 'portal',
        allDocuments: store.getDocuments(),
        internalBaseUrl: getInternalBaseUrl(),
      });

      store.addEnquiry(enquiryCase);

      const n8nConfig = store.getN8nConfig();
      if (enquiryCase.status === 'resolved_auto' && n8nConfig.autoLogOnResolution) {
        await logOutcomeToN8n(enquiryCase);
      }

      const latest = store.getEnquiryById(enquiryCase.id) || enquiryCase;
      return res.status(201).json({ enquiry: latest });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to process enquiry.';
      return res.status(500).json({ error: message });
    }
  });

  // ================= STAFF APPROVAL WORKFLOW =================
  app.post('/api/enquiries/:id/staff-review', async (req, res) => {
    try {
      const existing = store.getEnquiryById(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Enquiry case not found.' });
      }

      const decision = req.body?.decision;
      if (
        decision !== 'approved' &&
        decision !== 'approved_with_exception' &&
        decision !== 'rejected'
      ) {
        return res.status(400).json({ error: 'Invalid staff review decision.' });
      }

      const reviewedBy =
        cleanStr(req.body?.reviewedBy, 100) || 'Dr. Kavita Nair (Deputy Registrar)';
      const precedentDocId = cleanStr(req.body?.precedentDocId, 60) || undefined;
      const staffNotes = cleanStr(req.body?.staffNotes, 1000);
      const finalPublishedResponse =
        cleanStr(req.body?.finalPublishedResponse, 3000) ||
        existing.reviewerAssessment.finalDraft;

      if (!staffNotes) {
        return res.status(400).json({
          error: 'Staff justification / resolution notes are required.',
        });
      }

      const updatedStatus: EnquiryCase['status'] =
        decision === 'rejected' ? 'rejected_by_staff' : 'approved_by_staff';

      const updated: EnquiryCase = {
        ...existing,
        updatedAt: new Date().toISOString(),
        status: updatedStatus,
        staffReview: {
          reviewedBy,
          reviewedAt: new Date().toISOString(),
          decision,
          precedentDocId,
          staffNotes,
          finalPublishedResponse,
        },
      };

      store.updateEnquiry(updated);

      const n8nLog = await logOutcomeToN8n(updated);
      const latest = store.getEnquiryById(updated.id) || updated;

      return res.json({ enquiry: latest, n8nLog });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to submit staff review.';
      return res.status(500).json({ error: message });
    }
  });

  // ================= n8n INTEGRATION & WEBHOOKS =================
  app.get('/api/n8n/status', (req, res) => {
    const baseUrl = getRequestBaseUrl(req);
    res.json({
      config: store.getN8nConfig(),
      logs: store.getN8nLogs(),
      inboundWebhookUrl: `${baseUrl}/api/n8n/webhook/enquiry`,
    });
  });

  app.put('/api/n8n/config', (req, res) => {
    const rawUrl = typeof req.body?.outcomeWebhookUrl === 'string'
      ? req.body.outcomeWebhookUrl
      : '';
    const check = validateOutboundWebhookUrl(rawUrl);
    if (!check.valid) {
      return res.status(400).json({ error: check.error });
    }

    const autoLogOnResolution =
      typeof req.body?.autoLogOnResolution === 'boolean'
        ? req.body.autoLogOnResolution
        : true;

    const updated = store.updateN8nConfig({
      outcomeWebhookUrl: check.normalizedUrl ?? '',
      autoLogOnResolution,
    });

    return res.json({ config: updated });
  });

  app.get('/api/n8n/workflow-template', (req, res) => {
    const baseUrl = getRequestBaseUrl(req);
    res.json(buildExportableN8nWorkflowJson(baseUrl));
  });

  app.post('/api/n8n/webhook/enquiry', async (req, res) => {
    try {
      const sharedSecret = process.env.N8N_WEBHOOK_SHARED_SECRET;
      if (sharedSecret) {
        const headerToken = cleanStr(req.headers['x-n8n-token'], 256);
        if (!headerToken || !safeTokenEquals(headerToken, sharedSecret)) {
          return res.status(401).json({ error: 'Invalid or missing X-N8N-Token header.' });
        }
      }

      const studentName = cleanStr(req.body?.studentName, 100) || 'External Student';
      const studentId = cleanStr(req.body?.studentId, 40) || 'NB26-EXT-100';
      const program = cleanStr(req.body?.program, 100) || 'Undergraduate Program';
      const question = cleanStr(req.body?.question, 2000);
      const executionId =
        cleanStr(req.body?.executionId, 80) ||
        `n8n-exec-${randomUUID().slice(0, 8)}`;
      const channel =
        req.body?.channel === 'Telegram Bot' ||
        req.body?.channel === 'Campus Form' ||
        req.body?.channel === 'Web Portal'
          ? req.body.channel
          : 'Email Intake';

      if (question.length < 8) {
        return res.status(400).json({
          error: 'n8n webhook payload must include a question (minimum 8 characters).',
        });
      }

      const enquiryCase = await orchestrateEnquiryViaA2A({
        studentName,
        studentId,
        program,
        channel,
        question,
        source: 'n8n_webhook',
        n8nExecutionId: executionId,
        allDocuments: store.getDocuments(),
        internalBaseUrl: getInternalBaseUrl(),
      });

      store.addEnquiry(enquiryCase);

      store.addN8nLog({
        id: `n8n-log-${randomUUID().slice(0, 8)}`,
        timestamp: new Date().toISOString(),
        direction: 'inbound_enquiry',
        workflowName: 'Campus Email & Portal Intake -> Helpdesk',
        caseId: enquiryCase.id,
        endpoint: '/api/n8n/webhook/enquiry',
        httpStatus: enquiryCase.status === 'pending_staff_approval' ? 202 : 200,
        deliveryMode: 'local_ledger',
        summary: `Received ${channel} enquiry via n8n (${executionId}) from ${studentId}; ${
          enquiryCase.status === 'pending_staff_approval'
            ? 'routed to Staff Approval Queue.'
            : 'auto-resolved.'
        }`,
        payload: {
          executionId,
          studentId,
          channel,
          status: enquiryCase.status,
          conflictsDetected: enquiryCase.conflictsFlagged.length,
        },
      });

      const n8nConfig = store.getN8nConfig();
      if (enquiryCase.status === 'resolved_auto' && n8nConfig.autoLogOnResolution) {
        await logOutcomeToN8n(enquiryCase);
      }

      const latest = store.getEnquiryById(enquiryCase.id) || enquiryCase;

      return res.status(latest.status === 'pending_staff_approval' ? 202 : 200).json({
        caseId: latest.id,
        executionId,
        status: latest.status,
        requiresStaffApproval: latest.status === 'pending_staff_approval',
        conflictsCount: latest.conflictsFlagged.length,
        conflictsFlagged: latest.conflictsFlagged,
        citedDocs: latest.specialistAnalysis.citedDocIds,
        finalResponse: latest.reviewerAssessment.finalDraft,
        enquiry: latest,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to process n8n webhook enquiry.';
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/n8n/logs/:caseId/dispatch', async (req, res) => {
    const enquiry = store.getEnquiryById(req.params.caseId);
    if (!enquiry) {
      return res.status(404).json({ error: 'Case not found.' });
    }
    const log = await logOutcomeToN8n(enquiry);
    return res.json({ log, enquiry: store.getEnquiryById(enquiry.id) });
  });

  // ================= VITE / STATIC SERVING =================
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build artifacts not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Campus Desk listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
