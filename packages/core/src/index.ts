// @beep/core: the engine every front end shares.
export type { Session, Turn, TurnRef } from "./chat.ts";
export { buildPacket, turnView, pickPointers, searchHistory, searchResults, markResults, searchUnits, unitSimilarity, HISTORY_NOTICE, RECALL_HINT, TRUST_NOTE, type SearchSkip, type Packet, type PacketSegment, type PacketPointer, type BuildPacketInput, type SearchResult, type TurnView } from "./packet.ts";
export { assemblePrompt, messagePrompt, packetEmpty, SEARCH_TOOL, RECALL_TOOL, recall, PREFETCH_ID, FILES_PREFETCH_ID, LAST_ROUND_NOTE, withNote, PREFETCH_NOTE, BASH_DESCRIPTION, toolDefs, systemPrompt, LOOKUP_TOOLS, turnLookups, runLookup, type TurnLookups, type SystemPromptInput, type AssembledPrompt, type PromptParts, type MessagePromptInput, type MessagePromptResult, type PromptBlock, type PromptMessage } from "./prompt.ts";
export { FILES_TOOL, NO_FILES, NO_FILE_MATCHES, FileIndex, FileIndexCache, GitIgnore, codeWords, fileSearch, inScope, listFiles, queryMode, searchFiles, SEARCH_ROOTS, SKIP_DIRS, type FileSearch, type FileSearchInput, type FilesFs, type ListedFile } from "./filesearch.ts";
export { PROFILES, profileByName, type PointerPick, type Profile } from "./profiles.ts";
export { Bm25, type Hit } from "./bm25.ts";
export { splitIntoSegments, splitTurn, type Segment } from "./segments.ts";
export { contentWords, estimateTokens } from "./text.ts";
export type { Resolution } from "./resolver.ts";
export { extractRules } from "./registers.ts";
export { REGISTERS_TOOL, RESOLVE_TOOL, REGISTER_KINDS, readRegisters, resolveReference, type RegisterKind } from "./lookups.ts";
export { REMEMBER_TOOL, REMEMBERED, rememberNote, rememberResult, type Note } from "./notes.ts";
export { SymbolIndex, indexSource, identifiersIn, languageOf, lookupSymbols, type SymbolDef, type SymbolItem, type SymbolKind, type SymbolLookup, type SymbolBudget, type SourceFile } from "./symbols.ts";
export { UNIT_FEATURES, UNIT_WEIGHTS, unitProbability } from "./gate.ts";
export { staticEmbedder, fileEmbedder, embedModelOf, EMBED_FILES, wordPiece, readSafetensors, cosine, type Embed } from "./embed.ts";
export { isTallyQuestion, tallySearch, TALLY_FEATURES } from "./tally.ts";
export { compareCost, costOf, priceOf, promptTokens, PRICES, MINUTE, type CostCall, type CostTurn, type CostTotals, type Usage } from "./cost.ts";
export { REVIEW_MODEL, reviewRequest, reviewNote, REVISE_NOTE } from "./review.ts";
