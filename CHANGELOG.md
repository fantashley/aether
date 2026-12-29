# Changelog

What's new in each version of Aether, for the people who use it. How to release one is in the [README](README.md#releasing).

## 0.2.0 (2026-12-29)

Notifications on iPhone and iPad while Aether is closed, an unread count on the app's icon, and a look at your homeserver for its admins.

### Notifications

- The iPhone and iPad app can notify you while it isn't open. A notification says only "New message", and tapping it opens the room.
- Aether offers once to turn notifications on, wherever they can work
- The desktop app's icon shows how many messages you haven't read, on Mac and on Linux desktops that support it

### For homeserver admins

- See your homeserver's users, rooms and version, from **Server admin** in your profile. It can't change anything.
- You approve admin access on your sign-in page each time. It lasts a few minutes, and your everyday session never has it.
- On the website only, and only where the homeserver makes its admin pages reachable

### Phones

- A haptic tap when you press and hold a message, room, space or reaction
- A banner's buttons no longer sit in the middle of its text, and are easier to tap

### Known limits

- Notifications on iPhone and iPad while Aether is closed, and the count on the desktop icon, are new and haven't been confirmed on real devices yet
- In an encrypted group, an iPhone or iPad is notified of every message while Aether is closed
- The Android app only notifies you while it's running

## 0.1.0 (2026-12-28)

The first numbered version, and the first for testing on a phone.

### Messages

- Send text in Markdown, with code blocks, quotes, spoilers, mentions and slash commands
- Reply, quote, edit, delete, forward, pin and report messages, and link to one
- Threads
- Polls
- Reactions with any emoji; type `:` and a name to find one
- Record, send and play voice messages
- Send photos, videos and files by picking, pasting or dropping them. Location and other details are taken out of photos first.
- View images, videos and PDFs without leaving Aether
- Link previews, typing notices and read receipts

### Rooms and spaces

- Start a chat, create a room, join by address or explore public rooms
- Spaces: create, explore, arrange and invite people to them
- Room settings, members and moderation, and ignoring a person
- Favorites, low priority and unread marks, with sections you can sort, resize and collapse
- Search a room's messages, jump to a date, and switch rooms with Ctrl+K or ⌘K

### Calls and notifications

- Start and join voice and video calls
- Notifications for messages, invites and calls, closed once you've read them on another device

### Security

- End-to-end encryption, with device verification and key backup
- Export and import encryption keys
- See the devices signed in to your account, and sign them out

### Appearance

- Twenty themes, three message layouts, and any font installed on your device

### Apps

- Apps for iPhone and iPad, Android, Mac, Windows and Linux, which share the website's code

### Known limits

- Phone apps only notify you while they're running: there's no push service yet
