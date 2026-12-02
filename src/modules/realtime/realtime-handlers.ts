import { MessageRouter } from "./message-router.js";
import { AUDIO_ACK_INTERVAL_FRAMES } from "./realtime.constants.js";
import {
  audioFrameMessageSchema,
  echoMessageSchema,
  pingMessageSchema,
  subscribeMessageSchema,
  unsubscribeMessageSchema,
} from "./realtime.schemas.js";

/** The standard handlers. Never log message payloads here: they may contain audio or PHI. */
export function createDefaultMessageRouter(): MessageRouter {
  return new MessageRouter()
    .on(pingMessageSchema, (message, { connection }) => {
      const { clientTime } = message.payload;
      connection.send({
        type: "pong",
        id: message.id,
        payload: { serverTime: new Date().toISOString(), ...(clientTime === undefined ? {} : { clientTime }) },
      });
    })
    .on(echoMessageSchema, (message, { connection }) => {
      connection.send({ type: "echo", id: message.id, payload: { text: message.payload.text } });
    })
    .on(subscribeMessageSchema, (message, { connection, manager }) => {
      manager.subscribe(connection, message.payload.channel);
      connection.send({ type: "subscribed", id: message.id, payload: { channel: message.payload.channel } });
    })
    .on(unsubscribeMessageSchema, (message, { connection, manager }) => {
      manager.unsubscribe(connection, message.payload.channel);
      connection.send({ type: "unsubscribed", id: message.id, payload: { channel: message.payload.channel } });
    })
    .on(audioFrameMessageSchema, (message, { connection }) => {
      // Decoding stands in for real work (forwarding audio to speech-to-text later).
      const audioBytes = Buffer.from(message.payload.chunk, "base64").length;
      connection.audio.record(message.payload.sequence, audioBytes);

      const stats = connection.audio.stats;
      if (stats.framesReceived % AUDIO_ACK_INTERVAL_FRAMES === 0) {
        connection.send({ type: "audio.ack", id: message.id, payload: stats }, { droppable: true });
      }
    });
}
