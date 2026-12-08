use std::{collections::HashMap, ops::Range};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use lol_html::{HtmlRewriter, MemorySettings, Settings, element};
use ring::hmac;
use uuid::Uuid;

use super::{
    super::{MAX_SIZE, valid_artifact_id},
    ShareOrigin,
};

pub(super) const PROOF_LEN: usize = 43; // Unpadded base64url of a SHA-256 MAC.

pub(super) struct ImageLinks {
    key: hmac::Key,
    token: Uuid,
    revision: i64,
}

impl ImageLinks {
    pub(super) fn new(secret: Uuid, token: Uuid, revision: i64) -> Self {
        Self {
            key: hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()),
            token,
            revision,
        }
    }

    // Fixed-width fields bind the image to this link and this version of the HTML.
    fn message(&self, id: &str) -> [u8; 40] {
        let mut message = [0; 40];
        message[..16].copy_from_slice(self.token.as_bytes());
        message[16..24].copy_from_slice(&self.revision.to_be_bytes());
        message[24..].copy_from_slice(id.as_bytes());
        message
    }

    fn url(&self, origin: &str, id: &str) -> String {
        let proof = hmac::sign(&self.key, &self.message(id));
        format!(
            "{origin}/a/{}/image/{id}/{}",
            self.token,
            URL_SAFE_NO_PAD.encode(proof)
        )
    }

    pub(super) fn verify(&self, id: &str, proof: &str) -> bool {
        let mut bytes = [0; 32];
        URL_SAFE_NO_PAD
            .decode_slice(proof, &mut bytes)
            .is_ok_and(|n| hmac::verify(&self.key, &self.message(id), &bytes[..n]).is_ok())
    }

    pub(super) fn rewrite(&self, html: &str, origin: &ShareOrigin) -> Option<String> {
        let mut references = Vec::new();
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
                        let mut record = |offset: Range<usize>| {
                            let start = value.start + offset.start;
                            let candidate = &html[start..value.start + offset.end];
                            if let Some((id, len, relative)) =
                                image_reference(candidate, origin.reader_url.as_deref())
                            {
                                references.push(Reference {
                                    id,
                                    range: start..start + len,
                                    relative,
                                    anchor: tag == "a",
                                });
                            }
                        };
                        let raw = &html[value.clone()];
                        if name == "srcset" {
                            srcset_urls(raw, record);
                        } else {
                            let start = raw.len() - raw.trim_ascii_start().len();
                            record(start..start + raw.trim_ascii().len());
                        }
                    }
                    Ok(())
                }
            ));
        let mut parser = HtmlRewriter::new(settings, |_: &[u8]| {});
        parser.write(html.as_bytes()).ok()?;
        parser.end().ok()?;

        // With an authored base URL, a root-relative path need not refer to Spool.
        references.retain(|reference| !has_base || !reference.relative);
        let mut urls = HashMap::new();
        for reference in references.iter().filter(|reference| !reference.anchor) {
            urls.entry(reference.id)
                .or_insert_with(|| self.url(&origin.url, reference.id));
        }
        if urls.is_empty() {
            return None;
        }

        // Keep the author's markup, descriptors and unrelated URLs byte-for-byte.
        references.sort_unstable_by_key(|reference| reference.range.start);
        let mut rewritten = String::with_capacity(html.len());
        let mut cursor = 0;
        for reference in references {
            if let Some(url) = urls.get(reference.id) {
                rewritten.push_str(&html[cursor..reference.range.start]);
                rewritten.push_str(url);
                cursor = reference.range.end;
                if rewritten.len() + html.len() - cursor > MAX_SIZE * 2 {
                    return None;
                }
            }
        }
        rewritten.push_str(&html[cursor..]);
        Some(rewritten)
    }
}

struct Reference<'a> {
    id: &'a str,
    range: Range<usize>,
    relative: bool,
    anchor: bool,
}

fn image_reference<'a>(value: &'a str, reader: Option<&str>) -> Option<(&'a str, usize, bool)> {
    let url = value.split(['?', '#']).next()?;
    let (origin, path) = url.split_once("/artifacts/")?;
    let relative = origin.is_empty();
    if !relative && !origin.eq_ignore_ascii_case(reader?) {
        return None;
    }
    let id = path.strip_suffix("/content")?;
    valid_artifact_id(id).then_some((id, url.len(), relative))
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
    fn only_authored_image_attributes_create_image_links() {
        let origin = ShareOrigin::new("https://share.example.test")
            .unwrap()
            .with_reader("https://reader.example.test")
            .unwrap();
        let links = ImageLinks::new(Uuid::new_v4(), Uuid::new_v4(), 1);
        let image = "/artifacts/art_aaaaaaaaaaaa/content";
        let unused = "/artifacts/art_bbbbbbbbbbbb/content";
        let public = links.url(&origin.url, "art_aaaaaaaaaaaa");
        let prefix = format!(
            "<!-- <img src={unused}> --><script>const html = '<img src={unused}>'</script> \
             <a href={unused}>Other artifact</a><img src=https://other.example.test{image}>"
        );
        let input = format!(
            r#"{prefix}<img srcset="data:image/png;base64,YQ== 1x, {image}?size=2 2x" src={image}>"#
        );
        let expected = format!(
            r#"{prefix}<img srcset="data:image/png;base64,YQ== 1x, {public}?size=2 2x" src={public}>"#
        );
        assert_eq!(links.rewrite(&input, &origin).unwrap(), expected);

        let base = "<base href=https://other.example.test/>";
        let input = format!("{base}<img src={image}><img src=https://READER.example.test{image}>");
        let expected = format!("{base}<img src={image}><img src={public}>");
        assert_eq!(links.rewrite(&input, &origin).unwrap(), expected);
    }
}
