import SwiftUI

/// Class conversations between families and class teams — the same threads as the
/// website's Messages page. Parents see one thread per child's class; teachers see the
/// families in the classes they teach.
@MainActor
struct MessagesView: View {
    @Environment(AppSession.self) private var session
    @State private var list: ConversationListResponse?
    @State private var errorMessage: String?
    @State private var path: [ConversationTarget] = []
    @State private var showingNewMessage = false

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let errorMessage {
                    Section {
                        Label(errorMessage, systemImage: "wifi.exclamationmark")
                            .foregroundStyle(Theme.absent)
                        Button("Try Again") { Task { await load() } }
                    }
                }
                if let list {
                    if list.conversations.isEmpty {
                        ContentUnavailableView {
                            Label("No messages yet", systemImage: "bubble.left.and.bubble.right")
                        } description: {
                            Text(session.isStaff
                                 ? "Start a conversation with a family in one of your classes."
                                 : "Start a conversation with your child's class team.")
                        } actions: {
                            if !list.contacts.isEmpty {
                                Button("New Message") { showingNewMessage = true }
                            }
                        }
                    }
                    ForEach(list.conversations) { conversation in
                        NavigationLink(value: target(for: conversation)) {
                            ConversationRow(conversation: conversation, isStaff: session.isStaff)
                        }
                    }
                }
            }
            .overlay { if list == nil && errorMessage == nil { ProgressView() } }
            .navigationTitle("Messages")
            .navigationDestination(for: ConversationTarget.self) { target in
                ConversationView(target: target)
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showingNewMessage = true } label: { Image(systemName: "square.and.pencil") }
                        .accessibilityLabel("New message")
                        .disabled(list?.contacts.isEmpty ?? true)
                }
            }
            .sheet(isPresented: $showingNewMessage) {
                NewMessagePicker(contacts: list?.contacts ?? []) { contact in
                    showingNewMessage = false
                    path.append(target(for: contact))
                }
            }
            .refreshable { await load() }
            // Reload whenever the list is shown again, so unread counts clear after reading.
            .task(id: path.isEmpty) { if path.isEmpty { await load() } }
        }
        .badge(list?.conversations.reduce(0) { $0 + $1.unread } ?? 0)
    }

    private func target(for conversation: ConversationSummary) -> ConversationTarget {
        ConversationTarget(
            classId: conversation.classId,
            parentId: conversation.parentId,
            title: session.isStaff ? conversation.familyName : conversation.classLabel,
            conversationId: conversation.id
        )
    }

    private func target(for contact: MessageContact) -> ConversationTarget {
        let existing = list?.conversations.first { summary in
            summary.classId == contact.classId && summary.parentId == contact.parentId
        }
        return ConversationTarget(classId: contact.classId, parentId: contact.parentId,
                                  title: contact.label, conversationId: existing?.id)
    }

    private func load() async {
        guard let client = session.client else { return }
        do {
            list = try await client.get("conversations")
            errorMessage = nil
        } catch {
            errorMessage = session.handle(error)
        }
    }
}

private struct ConversationRow: View {
    let conversation: ConversationSummary
    let isStaff: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(isStaff ? conversation.familyName : conversation.classLabel)
                        .font(.headline)
                        .foregroundStyle(Theme.navy)
                    Spacer()
                    Text(Timestamp.short(conversation.updatedAt))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if isStaff {
                    Text(conversation.classLabel).font(.caption).foregroundStyle(.secondary)
                }
                Text(conversation.preview)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            if conversation.unread > 0 {
                Text("\(conversation.unread)")
                    .font(.caption2.bold())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Theme.forest, in: Capsule())
                    .accessibilityLabel("\(conversation.unread) unread")
            }
        }
        .padding(.vertical, 2)
    }
}

private struct NewMessagePicker: View {
    let contacts: [MessageContact]
    let onSelect: (MessageContact) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var searchText = ""

    var body: some View {
        NavigationStack {
            List(filtered) { contact in
                Button {
                    onSelect(contact)
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(contact.label).foregroundStyle(Color.primary)
                        Text(contact.detail).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            .searchable(text: $searchText)
            .navigationTitle("New Message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
    }

    private var filtered: [MessageContact] {
        let query = searchText.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else { return contacts }
        return contacts.filter {
            $0.label.localizedCaseInsensitiveContains(query) || $0.detail.localizedCaseInsensitiveContains(query)
        }
    }
}

/// One conversation: messages as chat bubbles, with a reply box when the user may reply.
@MainActor
struct ConversationView: View {
    @State var target: ConversationTarget
    @Environment(AppSession.self) private var session
    @State private var detail: ConversationDetail?
    @State private var errorMessage: String?
    @State private var draft = ""
    @State private var isSending = false
    // Reused when a send is retried, so a message that did reach the server isn't doubled.
    @State private var submissionKey = UUID().uuidString.lowercased()
    @FocusState private var composerFocused: Bool

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 10) {
                    if target.conversationId == nil && detail == nil {
                        Text("Write your first message below. The class team will be notified by email.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .padding(.top, 40)
                            .padding(.horizontal)
                    }
                    ForEach(detail?.messages ?? []) { message in
                        MessageBubble(message: message).id(message.id)
                    }
                }
                .padding()
            }
            .defaultScrollAnchor(.bottom)
            .onChange(of: detail?.messages.last?.id) { _, lastId in
                if let lastId { withAnimation { proxy.scrollTo(lastId, anchor: .bottom) } }
            }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .navigationTitle(target.title)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            // Light polling while the conversation is open, so replies show up.
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(20))
            }
        }
    }

    @ViewBuilder
    private var composer: some View {
        VStack(spacing: 6) {
            if let errorMessage {
                Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote)
                    .foregroundStyle(Theme.absent)
            }
            if detail?.canReply ?? true {
                HStack(alignment: .bottom, spacing: 8) {
                    TextField("Message", text: $draft, axis: .vertical)
                        .lineLimit(1...6)
                        .textFieldStyle(.roundedBorder)
                        .focused($composerFocused)
                    Button(action: send) {
                        if isSending {
                            ProgressView()
                        } else {
                            Image(systemName: "arrow.up.circle.fill").font(.title)
                        }
                    }
                    .disabled(isSending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityLabel("Send")
                }
            } else {
                Text("This family is no longer in this class, so replies are closed.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private func load() async {
        guard let client = session.client else { return }
        do {
            if target.conversationId == nil {
                // Opened from a child's page: continue the existing thread with this class
                // team if there is one, instead of showing an empty conversation.
                let list: ConversationListResponse = try await client.get("conversations")
                target.conversationId = list.conversations.first {
                    $0.classId == target.classId && $0.parentId == target.parentId
                }?.id
            }
            guard let id = target.conversationId else { return }
            detail = try await client.get("conversations/\(id)")
            errorMessage = nil
        } catch {
            errorMessage = session.handle(error)
        }
    }

    private func send() {
        let body = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty, !isSending, let client = session.client else { return }
        isSending = true
        errorMessage = nil
        let request = PostMessageRequest(classId: target.classId, parentId: target.parentId,
                                         body: body, submissionKey: submissionKey)
        Task {
            defer { isSending = false }
            do {
                let response: PostMessageResponse = try await client.send("POST", "conversations/messages", body: request)
                target.conversationId = response.conversationId
                draft = ""
                submissionKey = UUID().uuidString.lowercased()
                await load()
            } catch {
                errorMessage = session.handle(error) ?? "Not sent. Please try again."
            }
        }
    }
}

private struct MessageBubble: View {
    let message: ChatMessage

    var body: some View {
        HStack {
            if message.mine { Spacer(minLength: 40) }
            VStack(alignment: message.mine ? .trailing : .leading, spacing: 3) {
                if !message.mine {
                    Text(message.fromStaff ? "\(message.senderName) · Class team" : message.senderName)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                Text(message.body)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(message.mine ? Theme.forest : Color(.secondarySystemBackground),
                                in: RoundedRectangle(cornerRadius: 16))
                    .foregroundStyle(message.mine ? Color.white : Color.primary)
                    .textSelection(.enabled)
                if let date = message.date {
                    Text(date.formatted(date: .abbreviated, time: .shortened))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            if !message.mine { Spacer(minLength: 40) }
        }
    }
}
