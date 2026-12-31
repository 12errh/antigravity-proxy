export interface Content {
  parts?: Part[];
  content?: any;
  role: string;
}

export interface Part {
  text?: string;
  type?: string;
  thought?: boolean;
  functionCall?: FunctionCall;
  functionResponse?: FunctionResponse;
  inlineData?: { mimeType: string; data: string };
  image?: string;
  image_url?: { url: string };
  fileData?: { fileUri: string; mimeType: string };
}

export interface FunctionCall {
  name: string;
  args: Buffer | string;
}

export interface FunctionResponse {
  name: string;
  response: Buffer | string;
  /** Media returned by the tool, e.g. view_file on an image. */
  parts?: Part[];
}

export interface Tool {
  functionDeclarations?: FunctionDeclaration[];
}

export interface FunctionDeclaration {
  name: string;
  description: string;
  parameters: Schema | null;
  /** Plain JSON Schema, sent instead of `parameters` for some tools. */
  parametersJsonSchema?: Record<string, unknown>;
}

export interface Schema {
  type: string;
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: string[];
}

export interface GenerationConfig {
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  thinkingConfig?: { includeThoughts?: boolean; thinkingBudget?: number };
}

export interface ExternalChatMessage {
  role: string;
  parts: ExternalContentPart[];
  toolCallId?: string;
  name?: string;
}

export interface ExternalContentPart {
  text?: string;
  mimeType?: string;
  data?: Buffer;
  functionCall?: { name: string; arguments: Buffer };
  functionResponse?: { name: string; response: Buffer };
}

export interface ExternalFunctionDeclaration {
  name: string;
  description: string;
  parameters: Buffer;
}


