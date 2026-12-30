export type Attachment = { attachment_id: string; name: string; type: string; size: number }

export type ArtifactPage = {
  page_id: string
  title: string
  type: string
  revision: string
  size: number
}

export type Artifact = {
  artifact_id: string
  title: string
  source_label: string
  favorite: boolean
  session: string | null
  created_at: string
  updated_at: string
  expired_at?: string | null
  pages: ArtifactPage[]
  attachments: Attachment[]
  next_cursor: string | null
}

export type ArtifactResult = Pick<Artifact, "artifact_id" | "title" | "source_label" | "favorite"> & {
  default_page: Pick<ArtifactPage, "page_id" | "type">
  shared_page?: Pick<ArtifactPage, "page_id" | "title">
  matching_pages: Pick<ArtifactPage, "page_id" | "title">[]
  matching_attachments: Pick<Attachment, "attachment_id" | "name">[]
  more_matching_pages?: true
  more_matching_attachments?: true
}

export type ArtifactResults = { artifacts: ArtifactResult[]; next_cursor: string | null }

export function artifactHref(artifact: string, page?: string) {
  return `/artifacts/${artifact}${page ? `/pages/${page}` : ""}`
}

export function attachmentHref(artifact: string, attachment: string) {
  return `${artifactHref(artifact)}/attachments/${attachment}`
}

export type ArtifactSelection = { id: string; page?: string | undefined }

export function artifactSelection(pathname: string): ArtifactSelection | null {
  const match = /^\/artifacts\/(art_[a-z0-9]{12})(?:\/pages\/(page_[a-z0-9]{12}))?$/.exec(pathname)
  return match ? { id: match[1]!, page: match[2] } : null
}
