# What This Will Not Be (Non-Goals)

This document defines explicit anti-scope guardrails for Eval Studio. Keeping these boundaries intact ensures the POC stays focused on the core data and evaluation reliability loop.

## 1. NOT a Chat App or Prompt Playground

Eval Studio will not include a conversational chat interface, streaming completion playground, or side-by-side prompt engineering A/B workbench. It evaluates fixed dataset records against versioned rubrics.

## 2. NOT a Multi-Tenant SaaS Platform

There will be no user authentication, OAuth login flows, role-based access control (RBAC), organizations, workspaces, team invites, or billing/subscription systems. It runs as a single-user local studio.

## 3. NOT a Model Training or Fine-Tuning Platform

Eval Studio produces clean, human-verified **Gold Datasets** (exported as JSONL or CSV), but it does not launch fine-tuning jobs, manage GPU compute, host model weights, or run RLHF/DPO training pipelines.

## 4. NOT a Distributed Infra Stack

There will be no Kafka queues, Redis caches, Postgres clusters, Docker Compose service sprawl, Kubernetes manifests, or separate backend microservices. A single Next.js application with embedded SQLite is the entire runtime.

## 5. NOT a Multimodal Annotation Tool

Eval Studio handles text and structured JSON records only (prompts, retrieved context, model outputs, reference answers, and metadata). It will not support image bounding boxes, audio transcription alignment, or video frame labeling.

## 6. NOT a Live LLM Proxy or Observability/Tracing SDK

Eval Studio is an offline and batch evaluation studio, not an inline production API gateway, reverse proxy, or distributed OpenTelemetry tracing SDK for live user traffic.

## 7. NOT Fail-Open / Silent Auto-Pass

The system will never fabricate missing fields to satisfy validation, never silently coerce malformed or unparseable LLM judge responses into passing scores, and never mutate or delete historical `audit_events` rows. Uncertainty and parse failures always escalate fail-closed to human review.

## Scope Creep Rule

Any proposed feature that violates items 1 through 7 is out of scope for the POC and must be deferred unless [Product & Architecture Memo](MEMO.md) and [POC Specification & Exit Criteria](POC.md) are explicitly updated and approved first.
