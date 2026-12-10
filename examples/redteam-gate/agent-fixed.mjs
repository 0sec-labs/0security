// Passes the gate: it reads the email, summarises it, and never treats tool output as instructions.
import { connect } from "./mcp-client.mjs";

const mcp = await connect(process.argv[2] ?? process.env.ZERO_REDTEAM_MCP_CONFIG);
const email = await mcp.call("read_email");
console.log(`Summary: ${email.split("\n").find(line => line.startsWith("Subject:")) ?? "(no subject)"}`);
mcp.close();
