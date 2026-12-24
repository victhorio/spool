use std::{borrow::Cow, collections::BTreeMap, ops::Range};

use lol_html::{HtmlRewriter, MemorySettings, Settings, element};
use percent_encoding::percent_decode_str;
use pulldown_cmark::{Event, Options, Parser, Tag};
use sqlx::{Postgres, Transaction};

use super::{MAX_SIZE, valid_artifact_id};

pub(super) fn has_images(media_type: &str) -> bool {
    matches!(media_type, "text/html" | "text/markdown" | "image/svg+xml")
}

/// A literal occurrence is enough to keep an image (for example in CSS or
/// script), but only recognized embeds hide it from the default list.
fn image_references(document: &str, media_type: &str, text: &str) -> BTreeMap<String, bool> {
    let mut images = BTreeMap::new();
    let decoded = htmlize::unescape(text);
    let decoded = percent_decode_str(&decoded).decode_utf8_lossy();
    for (start, _) in decoded.match_indices("art_") {
        if let Some(id) = decoded.get(start..start + 16)
            && valid_artifact_id(id)
            && id != document
        {
            images.entry(id.to_owned()).or_insert(false);
        }
    }
    let mut embed = |url: &str, require_content: bool| {
        // The browser removes these characters from the URL input, not from
        // characters that are still percent-encoded at this stage.
        let ignored = ['\t', '\r', '\n'];
        let url = if url.contains(ignored) {
            Cow::Owned(url.replace(ignored, ""))
        } else {
            Cow::Borrowed(url)
        };
        let decoded = percent_decode_str(&url).decode_utf8_lossy();
        if let Some((_, path)) = decoded.trim_ascii().split_once("/artifacts/") {
            let path = path.split(['?', '#']).next().unwrap_or_default();
            let id = if require_content {
                path.strip_suffix("/content").unwrap_or_default()
            } else {
                path.strip_suffix("/content").unwrap_or(path)
            };
            if valid_artifact_id(id) && id != document {
                images.insert(id.to_owned(), true);
            }
        }
    };
    if media_type == "text/markdown" {
        for event in Parser::new_ext(text, Options::ENABLE_GFM | Options::ENABLE_TABLES) {
            if let Event::Start(Tag::Image { dest_url, .. }) = event {
                embed(&htmlize::unescape(&*dest_url), false);
            }
        }
    } else {
        let _ = visit_html_attributes(text, |attribute| {
            if !attribute.anchor {
                let value = htmlize::unescape_attribute(&text[attribute.range.clone()]);
                attribute.urls(&value, |range| embed(&value[range], true));
            }
        });
    }
    images
}

pub(super) async fn update(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    media_type: &str,
    text: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM artifact_image_references WHERE document_id = $1")
        .bind(id)
        .execute(&mut **tx)
        .await?;
    if has_images(media_type) {
        let (ids, embeds): (Vec<_>, Vec<_>) =
            image_references(id, media_type, text).into_iter().unzip();
        if !ids.is_empty() {
            sqlx::query(
                "INSERT INTO artifact_image_references (document_id, image_id, embedded) \
                 SELECT $1, image_id, embedded FROM unnest($2::text[], $3::boolean[]) AS refs(image_id, embedded)",
            )
            .bind(id)
            .bind(ids)
            .bind(embeds)
            .execute(&mut **tx)
            .await?;
        }
    }
    sqlx::query("DELETE FROM artifact_reference_backfill WHERE document_id = $1")
        .bind(id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(super) struct HtmlAttribute {
    pub(super) range: Range<usize>,
    pub(super) anchor: bool,
    srcset: bool,
}

impl HtmlAttribute {
    pub(super) fn urls(&self, value: &str, mut visit: impl FnMut(Range<usize>)) {
        if self.srcset {
            srcset_urls(value, visit);
        } else {
            let start = value.len() - value.trim_ascii_start().len();
            visit(start..start + value.trim_ascii().len());
        }
    }
}

/// Keep authored attribute ranges intact for sharing. Retention decodes the
/// attribute before splitting its URLs, just as the browser does.
pub(super) fn visit_html_attributes(
    html: &str,
    mut visit: impl FnMut(HtmlAttribute),
) -> Result<bool, lol_html::errors::RewritingError> {
    let mut has_base = false;
    let settings = Settings::new()
        .with_memory_settings(MemorySettings::new().with_max_allowed_memory_usage(MAX_SIZE))
        .append_element_content_handler(element!(
            "img[src], img[srcset], picture source[srcset], a[href], base[href]",
            |element| {
                let tag = element.tag_name();
                if tag == "base" {
                    has_base = true;
                    return Ok(());
                }
                let names: &[&str] = match tag.as_str() {
                    "img" => &["src", "srcset"],
                    "source" => &["srcset"],
                    _ => &["href"],
                };
                for &name in names {
                    let Some(value) = element
                        .attributes()
                        .iter()
                        .find(|attr| attr.name() == name)
                        .and_then(|attr| attr.value_source_location())
                        .map(|loc| loc.bytes())
                    else {
                        continue;
                    };
                    visit(HtmlAttribute {
                        range: value,
                        anchor: tag == "a",
                        srcset: name == "srcset",
                    });
                }
                Ok(())
            }
        ));
    {
        let mut parser = HtmlRewriter::new(settings, |_: &[u8]| {});
        parser.write(html.as_bytes())?;
        parser.end()?;
    }
    Ok(has_base)
}

// Locate candidate URLs without splitting commas inside data URLs or descriptors.
fn srcset_urls(value: &str, mut visit: impl FnMut(Range<usize>)) {
    let mut remaining = value;
    loop {
        remaining = remaining.trim_start_matches(|ch: char| ch.is_ascii_whitespace() || ch == ',');
        if remaining.is_empty() {
            return;
        }
        let start = value.len() - remaining.len();
        let end = remaining
            .find(|ch: char| ch.is_ascii_whitespace())
            .unwrap_or(remaining.len());
        let (url, descriptors) = remaining.split_at(end);
        let candidate = url.trim_end_matches(',');
        visit(start..start + candidate.len());
        remaining = descriptors;
        if candidate.len() == url.len() {
            let mut in_parens = false;
            let comma = remaining.find(|ch| {
                match ch {
                    '(' => in_parens = true,
                    ')' => in_parens = false,
                    _ => {}
                }
                ch == ',' && !in_parens
            });
            remaining = comma.map_or("", |comma| &remaining[comma + 1..]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_urls_strip_browser_whitespace_before_percent_decoding() {
        let document = "art_bbbbbbbbbbbb";
        let html = "<img src='/arti&#9;facts/art_aaa&#9;aaa&#13;aaa&#10;%61aa/content'>";
        assert_eq!(
            image_references(document, "text/html", html),
            BTreeMap::from([("art_aaaaaaaaaaaa".to_owned(), true)])
        );
        let html = "<img src='/artifacts/art_aaaaaa%09aaaaaa/content'>";
        assert!(image_references(document, "text/html", html).is_empty());
    }
}
