import { expect, type APIRequestContext } from "@playwright/test"
import type { Transcript } from "../src/api"

export async function compactSession(request: APIRequestContext, source: string, native: string): Promise<string> {
  const response = await request.get(`/api/sessions/${source}/${native}?view=timeline`)
  await expect(response).toBeOK()
  const session: Transcript = await response.json()
  expect(session).toMatchObject({ source_id: source, session_id: native, session: expect.stringMatching(/^\d+\/\d+$/) })
  return session.session
}
