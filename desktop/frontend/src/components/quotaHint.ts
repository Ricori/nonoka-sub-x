/** The sentence shown wherever cloud runs or LLM requests are spent, split around its link. */
export const quotaHintParts = ["如需更多免费用量，请", "加群", "联系管理员，我们将根据您的需求进行调整。"] as const;
export const quotaHintText = quotaHintParts.join("");
