import axios from 'axios';

export const api = axios.create({
  baseURL: '/api',
  timeout: 15000,
});

export async function adminSocket(channel: 'terminal' | 'system', signal: AbortSignal) {
  const { data } = await api.post(`/${channel}/ticket`, {}, { signal });
  signal.throwIfAborted();
  const url = new URL(`/api/${channel}/${channel === 'system' ? 'stream' : 'ws'}`, window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(url, ['gamecube.v1', data.ticket]);
}

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('gamecube_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401 && !window.location.pathname.startsWith('/login')) {
      localStorage.removeItem('gamecube_token');
      localStorage.removeItem('gamecube_user');
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);
