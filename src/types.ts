export type PartnerId = "billal" | "sadia";

export type StrictnessLevel = "gentle" | "balanced" | "strict";

export type TopicId = "free" | "daily" | "interview" | "travel" | "tech";

export interface PartnerProfile {
  id: PartnerId;
  name: string;
  genderLabel: string;
  voiceName: "Charon" | "Kore";
  roleTitle: string;
  voiceDescription: string;
  sampleLine: string;
  avatarUrl: string;
  accentColor: string;
}

export interface GrammarMistake {
  original: string;
  correction: string;
  category: string;
  explanation: string;
}

export interface GrammarAnalysis {
  hasMistakes: boolean;
  correctedSentence: string;
  naturalAlternative: string;
  encouragement: string;
  mistakes: GrammarMistake[];
}

export interface ConversationMessage {
  id: string;
  turnNumber: number;
  role: "user" | "partner";
  partnerId: PartnerId;
  text: string;
  timestamp: string;
  source: "live" | "voice-clip" | "text";
  audioBase64?: string;
  audioMimeType?: string;
  analysis?: GrammarAnalysis;
  analyzing?: boolean;
}
