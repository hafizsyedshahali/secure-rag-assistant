import { STARTERS, SUBJECT } from '@/lib/rag/config';
import { Chat } from './chat';

export default function Home() {
  return (
    <main>
      <h1>secure-rag-assistant</h1>
      <p className="note">
        Ask about {SUBJECT.name}. The knowledge base is a small sample; answers come only from it and may contain mistakes.
      </p>
      <Chat starters={STARTERS} />
    </main>
  );
}
