import { request } from 'node:http';
import { RELEASE_RULES } from '../src/rules/review';
import { InvalidReviewOutput, type ReviewModel } from '../src/review/evidence';
import { explainCheck, notePattern, objectiveOutcome, primaryChecks } from '../src/review/note';

export function localReviewModel(socketPath: string, name: string): ReviewModel {
  if (!socketPath.startsWith('/') || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) {
    throw new Error('The review model needs an absolute Unix socket path and a model revision label.');
  }
  return {
    name,
    async assess(checks, signal) {
      const suggestedOutcome = objectiveOutcome(checks);
      const primary = primaryChecks(checks);
      const schema = { anyOf: primary.map(focus => ({
        type: 'object',
        properties: {
          outcome: { enum: [...new Set([suggestedOutcome, 'unable_to_verify'])] },
          rule: { const: focus.rule },
          note: { type: 'string', pattern: notePattern(focus, checks) },
        },
        required: ['outcome', 'rule', 'note'],
        additionalProperties: false,
      })) };
      const body = JSON.stringify({
        messages: [
          { role: 'system', content: 'Write a short plain-text explanation for a human reviewer of this exact release. Keep the suggested outcome or abstain with unable_to_verify. Choose a primary rule from primaryRules and begin with a claim from that rule. You may begin with “For this release, ” or “The verifier found that ”. If another rule adds useful context, connect its claim with “, and ” or start a new sentence. Use the supplied claims. Do not infer safety, intent or missing facts.' },
          { role: 'user', content: JSON.stringify({
            suggestedOutcome, primaryRules: primary.map(check => check.rule),
            checks: checks.map(check => ({ ...check, policy: RELEASE_RULES[check.rule],
              claims: check.status === 'not_applicable' ? [] : explainCheck(check) })),
          }) },
        ],
        max_tokens: 150, reasoning_effort: 'none', temperature: 0, stream: false,
        response_format: { type: 'json_schema', json_schema: { name: 'release_review', strict: true, schema } },
        chat_template_kwargs: { enable_thinking: false },
      });
      const raw = await new Promise<string>((resolve, reject) => {
        const req = request({
          socketPath, path: '/v1/chat/completions', method: 'POST', signal,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        }, response => {
          if (response.statusCode !== 200) {
            response.destroy();
            reject(new Error('Local model unavailable.'));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('error', reject);
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 16_384) response.destroy(new InvalidReviewOutput('Local model response too large.'));
            else chunks.push(chunk);
          });
          response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
        req.on('error', reject);
        req.end(body);
      });
      try {
        const value = JSON.parse(raw)?.choices?.[0];
        if (value?.finish_reason === 'stop' && typeof value.message?.content === 'string') return JSON.parse(value.message.content) as unknown;
      } catch {
        throw new InvalidReviewOutput('Invalid local model response.');
      }
      throw new InvalidReviewOutput('Incomplete local model response.');
    },
  };
}
