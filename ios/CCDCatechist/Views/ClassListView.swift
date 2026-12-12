import SwiftUI

@MainActor
struct ClassListView: View {
    @Environment(AppSession.self) private var session
    @State private var classes: [ClassSummary] = []
    @State private var hasLoaded = false
    @State private var errorMessage: String?
    @State private var showingSettings = false

    var body: some View {
        NavigationStack {
            List {
                if let errorMessage {
                    Section {
                        Label(errorMessage, systemImage: "wifi.exclamationmark")
                            .foregroundStyle(Theme.absent)
                        Button("Try Again") { Task { await load() } }
                    }
                }

                if hasLoaded && classes.isEmpty && errorMessage == nil {
                    ContentUnavailableView(
                        "No classes yet",
                        systemImage: "person.3",
                        description: Text("When the Faith Formation office assigns you to a class, it will appear here.")
                    )
                }

                ForEach(classes) { ccdClass in
                    NavigationLink(value: ccdClass) {
                        ClassRow(ccdClass: ccdClass)
                    }
                }
            }
            .overlay {
                if !hasLoaded { ProgressView() }
            }
            .navigationTitle(greeting)
            .navigationDestination(for: ClassSummary.self) { ccdClass in
                ClassDetailView(summary: ccdClass)
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showingSettings = true } label: {
                        Image(systemName: "person.crop.circle")
                    }
                    .accessibilityLabel("Account")
                }
            }
            .sheet(isPresented: $showingSettings) { SettingsView() }
            .refreshable { await load() }
            .task { if !hasLoaded { await load() } }
        }
    }

    private var greeting: String {
        guard let first = session.user?.displayName.split(separator: " ").first else { return "My Classes" }
        return "Hello, \(first)"
    }

    private func load() async {
        guard let client = session.client else { return }
        do {
            let response: ClassListResponse = try await client.get("classes")
            classes = response.classes
            errorMessage = nil
        } catch {
            errorMessage = session.handle(error)
        }
        hasLoaded = true
    }
}

private struct ClassRow: View {
    let ccdClass: ClassSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(ccdClass.name)
                .font(.headline)
                .foregroundStyle(Theme.navy)
            if let partner = ccdClass.combinedWith {
                Text("Combined with \(partner)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 14) {
                if !ccdClass.classTime.isEmpty {
                    Label(ccdClass.classTime, systemImage: "clock")
                }
                if !ccdClass.classroom.isEmpty {
                    Label(ccdClass.classroom, systemImage: "door.left.hand.open")
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            HStack(spacing: 14) {
                Label("\(ccdClass.studentCount ?? 0) \(ccdClass.isAdult ? "on roster" : "students")", systemImage: "person.2.fill")
                if let next = ccdClass.nextSession {
                    Label("Next: \(SessionDate.short(next.date))", systemImage: "calendar")
                }
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(Theme.forest)
        }
        .padding(.vertical, 4)
    }
}
