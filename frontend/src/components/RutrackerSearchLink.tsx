import { ExternalLink } from 'lucide-react';

function normalizeBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl || '').trim();
  if (!raw) return 'https://rutracker.org';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {}
  return 'https://rutracker.org';
}

export function RutrackerSearchLink({ query, baseUrl }: { query: string; baseUrl?: string }) {
  const safeBase = normalizeBaseUrl(baseUrl);
  return (
    <a
      href={`${safeBase}/forum/tracker.php?nm=${encodeURIComponent(query)}`}
      target="_blank" rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 underline font-semibold shrink-0"
    >
      Открыть поиск в браузере <ExternalLink className="w-3.5 h-3.5" />
    </a>
  );
}
