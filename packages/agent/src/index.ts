// Public API for @tpsdev-ai/agent

// Runtime
export { AgentRuntime } from "./runtime/agent.js";
export { EventLoop } from "./runtime/event-loop.js";
export type { MailDeliverySource } from "./runtime/event-loop.js";
export { signedTrustTier } from "./runtime/types.js";
export type {
  AgentConfig,
  LLMConfig,
  AgentState,
  CompletionRequest,
  CompletionResponse,
  ToolCall,
  ToolSpec,
  LLMMessage,
  ToolResult,
  TrustLevel,
} from "./runtime/types.js";

// I/O
export { MailClient } from "./io/mail.js";
export type { MailMessage, MailDelivery, DeliverNextResult, DeliveryDeferral, DeliveryCompletion, DeliveryRelease } from "./io/mail.js";
export { MemoryStore } from "./io/memory.js";
export type { MemoryEvent } from "./io/memory.js";
export { ContextManager } from "./io/context.js";

// LLM
export { ProviderManager } from "./llm/provider.js";

// Tools
export { ToolRegistry } from "./tools/registry.js";
export type { Tool } from "./tools/registry.js";
export { createDefaultToolset } from "./tools/index.js";

// Governance
export { BoundaryManager } from "./governance/boundary.js";
export { ReviewGate } from "./governance/review-gate.js";

// Config
export { interpolateEnvInString, loadAgentConfig, readConfiguredWorkspace, refuseTildeWorkspace } from "./config.js";

// Flair integration
export { FlairContextProvider } from "./io/flair.js";
export type { FlairConfig } from "./runtime/types.js";

// Signing
export { signEnvelope, verifyEnvelope } from "./lib/signEnvelope.js";
export type { Envelope, ChainEntry, FlairClient, VerifyOk, VerifyReject } from "./lib/signEnvelope.js";
export { parseFlairPublicKey, PublicKeyFormatError } from "./lib/public-key.js";

export { isMailboxMessageFile } from "./lib/mailbox-filename.js";

// Mailbox policy (cli#380)
export {
  ENVELOPE_ID_SHAPE, ENVELOPE_ID_SHAPE_TEXT, isValidEnvelopeId, tryParseEnvelope, parseSignedEnvelope,
  decideEnvelopeForMailbox, isTopicRecipient, mailboxReplayStore, peekConsumedForMailboxRoot, hasCommittedMessageId,
  pendingPlacementEntries,
  placeCurRecord, fileIdentity, matchesFileIdentity,
  MAX_DELIVERY_PRESENTATIONS, DELIVERY_PRESENTATION_TTL_MS,
} from "./lib/mailbox-policy.js";
export type { MailboxPolicyRejectClass, MailboxPolicyResult, PlacementPhase, ReplayStore, FirstDelivery, PresentationAdvance, PresentationClaim, PlacementState, PlacementCompletion } from "./lib/mailbox-policy.js";
export { acquireMailLock, acquireMailLockSync, classifyOwnerToken, isValidPid, MAIL_LOCK_DIR, mailLockPath, pidState, pidStateFromProbeError, processIsGone, processStartToken } from "./lib/mail-lock.js";
export type { MailLock, OwnerTokenState, PidState } from "./lib/mail-lock.js";
export {
  KeyFormatError, AgentKeyError, AgentKeyConflictError,
  agentKeyCandidates, existingAgentKeyPaths, resolveAgentKeyPath,
  readAgentPrivateKey, readPrivateKeyAtPath, toEd25519Seed,
} from "./lib/agent-keys.js";

export { isValidAgentId } from "./lib/agent-id.js";
export { decodeRegistryPublicKey } from "./lib/registry-key.js";
export { BRIDGE_ADAPTERS, resolveBridgeAgentId, configureBridgeIdentity, bridgePrincipalIds, verifiedMailTier } from "./lib/bridge-identity.js";

export { RELAY_ACCEPT_LOCK_STRIPES, relayAcceptanceLockRoot, tryAcquireRelayMoveLock } from "./lib/relay-lock.js";
export {
  canonicalMailRoot, canonicalMailboxRoot, acceptanceLockRoot, mailboxLockRoot, configuredMailRoot,
} from "./lib/mail-lock-namespace.js";
