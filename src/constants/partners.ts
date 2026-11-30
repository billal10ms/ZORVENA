import { PartnerId, PartnerProfile, StrictnessLevel, TopicId } from "../types";
import billalAvatar from "../assets/images/billal_illustrated_avatar_1795980694239.jpg";
import sadiaAvatar from "../assets/images/sadia_illustrated_avatar_1795980694329.jpg";

export const PARTNERS: Record<PartnerId, PartnerProfile> = {
  billal: {
    id: "billal",
    name: "Billal",
    genderLabel: "Male Voice",
    voiceName: "Charon",
    roleTitle: "Structured Coach",
    voiceDescription:
      "Clear, steady male tone focused on sentence structure, verb tenses, and confident phrasing.",
    sampleLine:
      "Hi, I'm Billal. Speak naturally with me today, and I will catch every grammar slip and help you phrase your thoughts clearly.",
    avatarUrl: billalAvatar,
    accentColor: "#0284C7",
  },
  sadia: {
    id: "sadia",
    name: "Sadia",
    genderLabel: "Female Voice",
    voiceName: "Kore",
    roleTitle: "Expressive Coach",
    voiceDescription:
      "Warm, articulate female tone focused on conversational flow, prepositions, and natural everyday expressions.",
    sampleLine:
      "Hello! I'm Sadia. Don't worry about making mistakes—let's chat freely, and I'll gently polish your grammar as we talk.",
    avatarUrl: sadiaAvatar,
    accentColor: "#0F766E",
  },
};

export const STRICTNESS_OPTIONS: Array<{
  id: StrictnessLevel;
  label: string;
  description: string;
}> = [
  {
    id: "gentle",
    label: "Gentle",
    description: "Focus on flow; correct major grammar slips softly.",
  },
  {
    id: "balanced",
    label: "Balanced",
    description: "Correct every clear mistake and suggest natural phrasing.",
  },
  {
    id: "strict",
    label: "Every Detail",
    description: "Catch all tense, article, preposition, and phrasing errors.",
  },
];

export const TOPICS: Array<{
  id: TopicId;
  label: string;
  promptHint: string;
  starterSentence: string;
}> = [
  {
    id: "free",
    label: "Free Conversation",
    promptHint: "Open everyday conversation about your day, goals, or ideas.",
    starterSentence:
      "Yesterday I go to office and meet with my manager for discuss about the new project.",
  },
  {
    id: "daily",
    label: "Daily Life & Small Talk",
    promptHint: "Ordering coffee, chatting with neighbors, making weekend plans.",
    starterSentence:
      "Today morning I drinked two cup of coffee before go to the market.",
  },
  {
    id: "interview",
    label: "Job Interview",
    promptHint: "Answering behavioral questions, describing past projects, and strengths.",
    starterSentence:
      "I am working in software development since three years and I very like solve hard problem.",
  },
  {
    id: "travel",
    label: "Travel & Directions",
    promptHint: "Checking into hotels, asking for directions, airport conversations.",
    starterSentence:
      "Excuse me, can you tell me where is the nearest train station from here?",
  },
  {
    id: "tech",
    label: "Workplace & Standup",
    promptHint: "Explaining project updates, collaborating with teammates, giving feedback.",
    starterSentence:
      "I already finish the API integration yesterday, now I am wait for the design team reply.",
  },
];
