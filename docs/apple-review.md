# App Store review: how we answer Apple

For any app of ours. Jarad's standing order of 2027-01-01 covers the work from Apple's message to the app being back in
review, without asking first. It does not cover deleting a real player's account, spending money, or changing whether a
version goes live by itself after approval.

`mobile-deploy-hub-apple-review` (Candybar) notices a refusal and files the ticket. Then:

1. **Read the message.** App Store Connect, the app, App Review. Apple's API has states but not the message, so open it with
   the `ego-browser` skill.
2. **Fix what it names.** A fault in the app ships as a new build through the hub. "Information Needed" (guideline 2.1)
   needs answers and usually a recording, not a build.
3. **Put the answers in the review notes too**, in the app repo's listing file, and push them with `tools/listing.mjs`. The
   next reviewer reads the notes, not the old thread.
4. **Reply in App Store Connect** with the recording attached, then press Resubmit to App Review.
5. **Read the state back:** `node tools/apple-review-snapshot.mjs` must say `WAITING_FOR_REVIEW`.

## Before a first submission

A new app is often refused once under 2.1 only because these were missing from its review notes. Write them in first:

- what the app does and for whom, and how to reach each main feature;
- a login for the reviewer, or a sentence that none is needed;
- which outside services it uses (sign-in, data, payment, AI), and whether it differs by region;
- a link to, or an attached, screen recording on a **physical** device with the newest system: opening the app, its main
  flow, sign-in, account deletion, purchases, and reporting and blocking if people can post;
- proof of rights when it shows someone else's material or belongs to a regulated trade.

## The recording

Recording needs an unlocked iPhone or iPad that the Mac can reach (`xcrun devicectl list devices` says `connected` or
`available`), and the build Apple is reviewing or a newer one from TestFlight.

```sh
xcrun devicectl device capture screenrecording --device <UDID> --destination <new>.mp4 --duration <seconds>
```

The command is from Xcode's own help and has not been run on our iPad yet. Control Center's screen recording does the same by hand.

**Account deletion:** film up to the last confirmation and cancel there. That shows where it is without deleting anyone.
If Apple asks for the deletion itself, use a player made for it, never a real one.
