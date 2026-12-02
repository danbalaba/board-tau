import Pusher from "pusher-js";

const cleanEnv = (val: string | undefined) => (val || "").replace(/['"]/g, '');

const PusherConstructor: any = (Pusher as any)?.default || Pusher;

const dummyChannel = { bind: () => {}, unbind: () => {}, unbind_all: () => {} };

let realClient: any = null;

/**
 * Lazily instantiates Pusher ONLY when an authenticated view actually subscribes
 * to a real-time channel. Logged-out guests browsing public pages open 0 WebSockets.
 */
function getOrCreatePusherClient(): any {
  if (typeof window === 'undefined' || typeof PusherConstructor !== 'function') {
    return null;
  }
  if (!realClient) {
    const appKey = cleanEnv(process.env.NEXT_PUBLIC_PUSHER_APP_KEY);
    if (!appKey) return null;
    realClient = new PusherConstructor(appKey, {
      cluster: cleanEnv(process.env.NEXT_PUBLIC_PUSHER_CLUSTER),
      channelAuthorization: {
        endpoint: '/api/pusher/auth',
        transport: 'ajax',
      },
    });
  }
  return realClient;
}

export function disconnectPusher(): void {
  if (realClient && typeof realClient.disconnect === 'function') {
    realClient.disconnect();
    realClient = null;
  }
}

export const pusherClient: any = {
  subscribe: (channelName: string) => {
    const client = getOrCreatePusherClient();
    if (!client) return dummyChannel;
    return client.subscribe(channelName);
  },
  unsubscribe: (channelName: string) => {
    if (!realClient) return;
    realClient.unsubscribe(channelName);
  },
  channel: (channelName: string) => {
    if (!realClient) return undefined;
    return realClient.channel(channelName);
  },
  bind: (eventName: string, callback: (...args: any[]) => void) => {
    const client = getOrCreatePusherClient();
    if (!client) return;
    client.bind(eventName, callback);
  },
  unbind: (eventName?: string, callback?: (...args: any[]) => void) => {
    if (!realClient) return;
    realClient.unbind(eventName, callback);
  },
  disconnect: () => {
    disconnectPusher();
  },
  get connection() {
    return realClient?.connection;
  },
};
