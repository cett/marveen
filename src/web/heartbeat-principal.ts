// The name of the heartbeat agent (also the agent id of its fleet token). A leaf module with no imports: a route reads the
// name from here without importing the scaffold, which pulls in config.js (tests mock that module, so the import would break them).
export const HEARTBEAT_AGENT_NAME = 'heartbeat'
