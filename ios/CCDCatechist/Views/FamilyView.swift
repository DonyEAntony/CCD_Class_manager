import SwiftUI

/// A family's home: each child's class and next class day, plus the family balance.
@MainActor
struct FamilyView: View {
    @Environment(AppSession.self) private var session
    @State private var family: FamilyResponse?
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

                if let family {
                    if family.children.isEmpty {
                        ContentUnavailableView {
                            Label("No children registered", systemImage: "figure.2.and.child.holdinghands")
                        } description: {
                            Text("Register your children for Faith Formation on the parish website. They will appear here once registered.")
                        } actions: {
                            if let url = session.serverURL?.appendingPathComponent("registration/children") {
                                Link("Register on the website", destination: url)
                            }
                        }
                    } else {
                        if let next = nextClass(family.children) {
                            Section("Next class") { NextClassCard(next: next) }
                        }
                        Section("My children") {
                            ForEach(family.children) { child in
                                NavigationLink(value: child) { ChildRow(child: child) }
                            }
                        }
                    }
                    if !family.payments.history.isEmpty || family.payments.balance != nil || family.payments.needsOfficeReview {
                        Section("Registration fees") {
                            NavigationLink {
                                PaymentsView(payments: family.payments)
                            } label: {
                                BalanceRow(payments: family.payments)
                            }
                        }
                    }
                }
            }
            .overlay { if family == nil && errorMessage == nil { ProgressView() } }
            .navigationTitle(greeting)
            .navigationDestination(for: Child.self) { child in
                ChildDetailView(child: child)
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showingSettings = true } label: { Image(systemName: "person.crop.circle") }
                        .accessibilityLabel("Account")
                }
            }
            .sheet(isPresented: $showingSettings) { SettingsView() }
            .refreshable { await load() }
            .task { if family == nil { await load() } }
        }
    }

    private var greeting: String {
        guard let first = session.user?.displayName.split(separator: " ").first else { return "My Family" }
        return "Hello, \(first)"
    }

    private struct NextClass {
        let session: ClassSession
        let children: [Child]
    }

    /// The soonest upcoming class day across all children, and which children it is for.
    private func nextClass(_ children: [Child]) -> NextClass? {
        let withSessions = children.filter { !$0.upcomingSessions.isEmpty }
        guard let soonest = withSessions.compactMap({ $0.upcomingSessions.first })
            .min(by: { $0.date < $1.date }) else { return nil }
        return NextClass(session: soonest,
                         children: withSessions.filter { $0.upcomingSessions.first?.date == soonest.date })
    }

    private struct NextClassCard: View {
        let next: NextClass

        var body: some View {
            VStack(alignment: .leading, spacing: 6) {
                Text(SessionDate.long(next.session.date))
                    .font(.headline)
                    .foregroundStyle(Theme.navy)
                Label(next.session.description.isEmpty ? next.session.eventLabel : "\(next.session.eventLabel) · \(next.session.description)",
                      systemImage: next.session.eventSymbol)
                    .font(.subheadline)
                ForEach(next.children) { child in
                    if let info = child.classInfo {
                        Text("\(child.name): \([info.classTime, info.classroom].filter { !$0.isEmpty }.joined(separator: " · "))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                if next.session.tentative == true {
                    Text("Estimated date. The parish calendar has not been published yet.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private func load() async {
        guard let client = session.client else { return }
        do {
            family = try await client.get("family")
            errorMessage = nil
        } catch {
            errorMessage = session.handle(error)
        }
    }
}

private struct ChildRow: View {
    let child: Child

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(child.name).font(.headline).foregroundStyle(Theme.navy)
                Spacer()
                StatusBadge(child: child)
            }
            Text(child.classInfo?.name ?? child.grade)
                .font(.subheadline)
            if let info = child.classInfo, !info.classTime.isEmpty {
                Label(info.classTime, systemImage: "clock")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}

struct StatusBadge: View {
    let child: Child

    var body: some View {
        let color: Color = child.isEnrolled ? Theme.forest : .orange
        Text(child.statusLabel)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(color.opacity(0.15), in: Capsule())
            .foregroundStyle(color)
    }
}

private struct BalanceRow: View {
    let payments: FamilyPayments

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("Balance due")
                if payments.needsOfficeReview {
                    Text("The office is confirming your charges")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
            if let balance = payments.balance {
                Text(balance == 0 ? "Paid in full" : Money.format(balance))
                    .font(.headline)
                    .foregroundStyle(balance == 0 ? Theme.forest : Theme.navy)
            } else {
                Text("—").foregroundStyle(.secondary)
            }
        }
    }
}

@MainActor
struct ChildDetailView: View {
    let child: Child
    @Environment(AppSession.self) private var session

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text(child.name)
                        .font(.system(.title2, design: .serif, weight: .semibold))
                        .foregroundStyle(Theme.navy)
                    HStack {
                        Text(child.grade).foregroundStyle(.secondary)
                        StatusBadge(child: child)
                    }
                    if !child.schoolYear.isEmpty {
                        Text("School year \(child.schoolYear)").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 4)
            }

            if let info = child.classInfo {
                Section("Class") {
                    LabeledContent("Class", value: info.name)
                    if !info.classTime.isEmpty { LabeledContent("When", value: info.classTime) }
                    if !info.classroom.isEmpty { LabeledContent("Room", value: info.classroom) }
                    if !info.catechists.isEmpty {
                        LabeledContent(info.catechists.count == 1 ? "Catechist" : "Catechists",
                                       value: info.catechists.joined(separator: ", "))
                    }
                    if let parentId = session.user?.id {
                        NavigationLink {
                            ConversationView(target: ConversationTarget(
                                classId: info.id, parentId: parentId, title: info.name, conversationId: nil))
                        } label: {
                            Label("Message the class team", systemImage: "bubble.left.and.bubble.right")
                        }
                    }
                }

                Section("Attendance this year") {
                    LabeledContent("Present", value: "\(child.attendance.present)")
                    LabeledContent("Absent", value: "\(child.attendance.absent)")
                }

                Section {
                    if child.upcomingSessions.isEmpty {
                        Text("No upcoming class days are scheduled yet.").foregroundStyle(.secondary)
                    }
                    ForEach(child.upcomingSessions) { item in
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: item.eventSymbol)
                                .foregroundStyle(Theme.forest)
                                .frame(width: 24)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(SessionDate.long(item.date))
                                Text(item.description.isEmpty ? item.eventLabel : "\(item.eventLabel) · \(item.description)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                } header: {
                    Text("Upcoming")
                } footer: {
                    if child.upcomingSessions.contains(where: { $0.tentative == true }) {
                        Text("These dates are estimated from the class time until the parish publishes the calendar.")
                    }
                }
            } else {
                Section {
                    Text("\(child.name)'s registration is being reviewed. The class, schedule and catechists will appear here once the Faith Formation office accepts it.")
                        .foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle(child.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct PaymentsView: View {
    let payments: FamilyPayments

    var body: some View {
        List {
            Section {
                if let balance = payments.balance {
                    LabeledContent("Balance due") {
                        Text(balance == 0 ? "Paid in full" : Money.format(balance))
                            .font(.headline)
                            .foregroundStyle(balance == 0 ? Theme.forest : Theme.navy)
                    }
                }
                if let total = payments.totalPaid {
                    LabeledContent("Total paid", value: Money.format(total))
                }
            } footer: {
                if payments.needsOfficeReview {
                    Text("The Faith Formation office is confirming your family's charges, so a balance can't be shown yet. Please contact the office with questions.")
                } else {
                    Text("Payments are recorded by the Faith Formation office. Contact the office with any questions about your balance.")
                }
            }

            if payments.years.count > 0 {
                Section("By school year") {
                    ForEach(payments.years) { year in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(year.schoolYear.isEmpty ? "Registration" : year.schoolYear).font(.headline)
                            HStack {
                                Text("Fees \(Money.format(year.fees))")
                                Spacer()
                                Text("Paid \(Money.format(year.paid))")
                            }
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        }
                    }
                }
            }

            Section("Payment history") {
                if payments.history.isEmpty {
                    Text("No payments recorded yet.").foregroundStyle(.secondary)
                }
                ForEach(payments.history) { payment in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(payment.students.joined(separator: ", "))
                            Text([payment.date.map(SessionDate.short), payment.method.isEmpty ? nil : payment.method.capitalized]
                                .compactMap { $0 }.joined(separator: " · "))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Text(payment.amount.map(Money.format) ?? "—")
                    }
                }
            }
        }
        .navigationTitle("Registration Fees")
        .navigationBarTitleDisplayMode(.inline)
    }
}
