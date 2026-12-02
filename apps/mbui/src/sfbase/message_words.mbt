// What a person wrote, as a chat draws it on the phone and the desktop (src/sfapp/messages.mbt, src/sfdesk/message.mbt):
// references to chats and web addresses written bare as links; and how every time in the app is said.

///|
/// Whether times say when (pressed, every one in the app says the other: the web's ui.tsx useAbsoluteTime), not how
/// long ago. A signal: what a node shows of a time follows it.
// kept across runs: false as a run begins (pages.mbt)
pub let absolute_times : @signals.Signal[Bool] = @signals.signal(false, same=fn(a, b) { a == b })

///|
/// How much of `accent` a reference's `@` has.
let ref_at_alpha : Double = 0.7

///|
/// A person's words in the runs the core read them in (a message's `words`: refLinks.ts personWords; what was sent from
/// here, its outbox row's, or before the core has it its `ref.words`: draftWords): a reference to a chat `@` a little
/// lighter and its title in `accent` (one written bare reading as `chat_title` says; a composer's mark its title), a web
/// address a link; each set as the core says they marked it (`b` bold, `i` slanted, `s` struck through, `code` code in
/// its line, `pre` a block of code: the code face alone, its lines as written; `li` where the marks of a list's
/// items start in it, the rest of each one's line wrapped to where its mark ends).
pub fn words_runs(
  parts : Array[Json],
  accent : Int64,
  chat_title? : (String) -> String? = fn(_) { None },
  service_inline? : (@sf.LinkTo) -> @sf.ServiceInline? = fn(_) { None },
) -> Array[@ui.Run] {
  let out : Array[@ui.Run] = []
  for p in parts {
    let words = text(Some(p), "text")
    let link = text(Some(p), "link")
    let set = fn(key : String) { field(Some(p), key) is Some(True) }
    let bold = set("b")
    let italic = set("i")
    let strike = set("s")
    let to = match field(Some(p), "to") {
      Some(v) => @sf.link_to_of(v, bare=words == link)
      None => @sf.no_link_to
    }
    if link != "" && to.card == "service" {
      let info = service_inline(to)
      let shown = match info {
        Some(s) if words == link && s.title != "" => s.title
        _ => words
      }
      let (status, stopped) = match info {
        Some(s) => (s.status, s.stopped)
        None => ("", false)
      }
      @sf.service_chip_runs(out, link, shown, status, stopped, bold~, emph=italic, strike~)
      continue
    }
    match field(Some(p), "ref") {
      Some(True) => {
        let title = if words == link { chat_title(link).unwrap_or(link) } else { words }
        out.push(@ui.span("@", link~, color=@sf.alpha(accent, ref_at_alpha), bold~, italic~, strike~))
        out.push(@ui.span(title, link~, color=accent, bold~, italic~, strike~))
      }
      _ => {
        // (the marks of a list's items in it, each from where `li` says up to and with its space: runs that lead
        // their lines, @ui.leads; the words between as they are)
        let mut at = 0
        for o in items(Some(p), "li") {
          let from = match o {
            Number(n, ..) => n.to_int()
            _ => -1
          }
          guard from >= at && from < words.length() else { continue }
          let mut to_i = from
          while to_i < words.length() && words.unsafe_get(to_i).to_int() != 32 {
            to_i += 1
          }
          to_i = if to_i < words.length() { to_i + 1 } else { to_i }
          if from > at {
            out.push(@ui.span(words.unsafe_substring(start=at, end=from), link~, bold~, italic~, strike~))
          }
          out.push(@ui.span(words.unsafe_substring(start=from, end=to_i), ground=Some(@ui.leads)))
          at = to_i
        }
        let rest = if at == 0 { words } else { words.unsafe_substring(start=at, end=words.length()) }
        if at == 0 || rest != "" {
          out.push(@ui.span(rest, link~, bold~, italic~, strike~, code=set("code"), mono=set("pre")))
        }
        if link != "" && @sf.is_external_web_link(link, to) {
          out.push(@sf.external_arrow_run(link, bold~, emph=italic, strike~))
        }
      }
    }
  }
  out
}

///|
/// What a person wrote as every place draws it, in a message, on its way there: the core's runs of it (`runs`, words_runs),
/// else the words as they are. Nothing makes up runs the core did not give: a row without them draws its words as
/// written in a test as on a device (a fixture's rows carry them as the core's do).
pub fn person_runs(
  words : String,
  runs : Json?,
  accent : Int64,
  chat_title? : (String) -> String? = fn(_) { None },
  service_inline? : (@sf.LinkTo) -> @sf.ServiceInline? = fn(_) { None },
) -> Array[@ui.Run] {
  match runs {
    Some(Array(parts)) => words_runs(parts, accent, chat_title~, service_inline~)
    _ => [@ui.plain(words)]
  }
}
