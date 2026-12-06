import { Agent, type Connection, type WSMessage } from "agents";

// One instance per repo; this.name is "owner--repo".
// Step 1: proves routing, the Durable Object and the WebSocket work. Echoes messages back.
export class RepoAgent extends Agent<Env> {
  onConnect(connection: Connection) {
    connection.send(JSON.stringify({ type: "hello", repo: this.name }));
  }

  onMessage(connection: Connection, message: WSMessage) {
    connection.send(JSON.stringify({ type: "echo", text: String(message) }));
  }
}
