// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// SIEM push (`siem-push`): durable delivery of the audit log to Splunk HEC, Microsoft Sentinel, Datadog, Elastic and
// generic webhooks, with a chain proof per batch, a health view and backfill. See push.ts.
export { SIEM_CONFIG_ENV, SIEM_SINK_TYPES, WEBHOOK_FORMATS, SiemConfigError, checkSinkUrl, loadSiemConfig, parseSiemConfig, routeMatches } from "./config.js";
export type { SiemConfig, SiemRoute, SiemSinkConfig, SiemSinkType, SiemTls, WebhookFormat } from "./config.js";
export { CHAIN_HEADER, baseRecord, chainProof, formatChainHeader, parseChainHeader, toDatadog, toEcs, toSentinel, toSplunk, verifyChainBatches } from "./mappers.js";
export type { ChainProof, SiemContext, SiemEvent, SiemOutcome } from "./mappers.js";
export { classify, createConnector, httpPost } from "./connectors.js";
export type { Connector, DeliveryResult, HttpPost, HttpReply } from "./connectors.js";
export { BACKFILL_PREFIX, createSiemPush, requestSiemBackfill } from "./push.js";
export type { SiemHandover, SiemHealth, SiemPush, SiemPushOptions, SiemQueue, SiemSource, SinkHealth, SinkHealthState } from "./push.js";
