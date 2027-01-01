import { generateChatCompletion, streamResponse } from "npm:@lovable.dev/ai-gateway@0.4.1";
import type {} from "../_shared/ai-gateway/models.d.ts";
import { cleanBoxes, cleanGarment, GridBox, hangerFillPrompt, HANGER_LOCATE_PROMPT, HANGER_MARK_PROMPT, HANGER_LOCATE_SCHEMA } from "./prompts.ts";

/** Ask the image model to fill the blanked-out hanger gaps. */
export function fillHangerGaps(imageUrl: string, aspectRatio: string, garment?: string): Promise<string> {
  return editArea(hangerFillPrompt(garment), imageUrl, aspectRatio);
}

/** Ask the image model to paint the hanger pink, so the app can trace its exact outline. */
export function markHanger(imageUrl: string, aspectRatio: string): Promise<string> {
  return editArea(HANGER_MARK_PROMPT, imageUrl, aspectRatio);
}

async function editArea(prompt: string, imageUrl: string, aspectRatio: string): Promise<string> {
  const data = await generateChatCompletion({
    // Same model the gateway resolved the retired preview alias to.
    model: 'google/gemini-2.5-flash-image',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: imageUrl } },
      ],
    }],
    modalities: ['image', 'text'],
    // Same proportions as the area we sent, so the result lines up with the photo
    image_config: { aspect_ratio: aspectRatio },
  });
  const message = data.choices?.[0]?.message;
  if (message?.refusal) throw new Error('The image could not be edited. Your original photo is unchanged.');
  const edited = message?.images?.[0]?.image_url?.url;
  if (!edited) throw new Error('No edited image was returned. Your original photo is unchanged.');
  return edited;
}

/** Find where the hanger is, and which labels/logos must never be touched. */
export async function locateHanger(imageUrl: string): Promise<{ hanger: GridBox[]; protect: GridBox[]; garment: string }> {
  const stream = await streamResponse({
    model: 'openai/gpt-6-astra',
    // Measuring boxes needs no long thinking: this halves the wait with the same boxes
    reasoning: { effort: 'low' },
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: HANGER_LOCATE_PROMPT },
        { type: 'input_image', image_url: imageUrl, detail: 'high' },
      ],
    }],
    text: { format: { type: 'json_schema', name: 'hanger_location', schema: HANGER_LOCATE_SCHEMA, strict: true } },
  });
  let text = '';
  let completed = false;
  for await (const event of stream) {
    if (event.type === 'response.output_text.delta') text += event.delta;
    if (event.type === 'response.completed') completed = true;
  }
  if (!completed) throw new Error('The hanger could not be located. Your original photo is unchanged.');
  const parsed = JSON.parse(text);
  return { hanger: cleanBoxes(parsed.hanger), protect: cleanBoxes(parsed.protect), garment: cleanGarment(parsed.garment) };
}
