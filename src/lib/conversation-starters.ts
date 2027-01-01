/** First messages that work without any context and show what the Wisp can do. */
const GENERAL_STARTERS = [
  "What can you help me with?",
  "Help me plan my week",
  "Every morning, send me a short summary of the news",
  "How can I connect you to my email or calendar?",
];

/** The prompts an empty conversation offers to send. */
export function conversationStarters(): ReadonlyArray<string> {
  return GENERAL_STARTERS;
}
