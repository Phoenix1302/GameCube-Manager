import { ExternalLink } from 'lucide-react';

export function RutrackerSearchLink({ query }: { query: string }) {
  return (
    <a
      href={`https://rutracker.org/forum/tracker.php?nm=${encodeURIComponent(query)}`}
      target="_blank" rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 underline font-semibold"
    >
      Открыть поиск в браузере <ExternalLink className="w-3.5 h-3.5" />
    </a>
  );
}
