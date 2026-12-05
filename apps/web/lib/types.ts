export interface SearchResult {
  chunkId: number;
  rank: number;
  score: number;
  title: string;
  text: string;
  sentences: string[];
  gold?: { isGold: boolean; sentIds: number[] };
}

export interface SearchResponse {
  config: string;
  k: number;
  results: SearchResult[];
  timingsMs: Record<string, number>;
  license: { spdx: string; attribution: string };
}

export interface QuestionItem {
  id: string;
  text: string;
  type: 'bridge' | 'comparison';
}

export interface QuestionDetail extends QuestionItem {
  answer: string;
  gold: { chunkId: number; title: string; sentIds: number[] }[];
}

export interface ApiErrorBody {
  code: string;
  message: string;
}
