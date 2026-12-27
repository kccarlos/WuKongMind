import SwiftUI
import UIKit
import XCTest
@testable import WukongMind

/// Every number `BrowserBarMorphMetrics` gives today, against the numbers recorded in
/// `Fixtures/BrowserBar/geometry.txt`. The bar's morph is tuned; a change here must be one the design asks for.
///
/// To record on purpose: `TEST_RUNNER_RECORD_BAR_GEOMETRY=1 xcodebuild test … -only-testing:<this class>`,
/// then show the fixture's diff in the pull request.
@MainActor
final class BrowserBarGeometryBaselineTests: XCTestCase {
    private typealias M = BrowserBarMorphMetrics

    /// Rows of numbers; the first column names the row.
    private struct Table {
        var name: String
        var columns: [String]
        var rows: [[Double]]

        var text: String {
            let cells = [columns] + rows.map { $0.map(Self.format) }
            let widths = columns.indices.map { column in cells.map { $0[column].count }.max() ?? 0 }
            return "## \(name)\n" + cells.map { row in
                zip(row, widths).map { String(repeating: " ", count: $1 - $0.count) + $0 }.joined(separator: "  ")
            }.joined(separator: "\n") + "\n"
        }

        static func format(_ value: Double) -> String {
            let rounded = (value * 1000).rounded() / 1000
            return rounded == rounded.rounded() ? String(Int(rounded)) : String(rounded)
        }

        static func parse(_ text: String) -> [String: Table] {
            var tables: [String: Table] = [:]
            for block in text.components(separatedBy: "## ").dropFirst() {
                let lines = block.split(separator: "\n").map(String.init)
                guard lines.count > 1 else { continue }
                let cells = lines.dropFirst().map { $0.split(separator: " ").map(String.init) }
                tables[lines[0]] = Table(
                    name: lines[0], columns: cells[0], rows: cells.dropFirst().map { $0.map { Double($0) ?? .nan } }
                )
            }
            return tables
        }
    }

    private struct Layout {
        var name: String
        /// Widths that must all give the numbers of this one table.
        var widths: [CGFloat]
        var isSplit = false
        var isLandscape = false
        var showsSplitVoice = false
        /// Text sizes of the pill and of the full bar.
        var fonts: (pill: CGFloat, full: CGFloat) = (13, 15)
    }

    private static let layouts: [Layout] = [
        Layout(name: "portrait 320", widths: [320]),
        Layout(name: "portrait 375", widths: [375]),
        Layout(name: "portrait 390", widths: [390]),
        Layout(name: "portrait 430", widths: [430]),
        Layout(name: "portrait 390, largest text", widths: [390], fonts: (19, 21)),
        // The same four phones on their side.
        Layout(name: "landscape 568, 667, 844, 932", widths: [568, 667, 844, 932], isLandscape: true),
        Layout(name: "iPad split 500", widths: [500], isSplit: true, isLandscape: true),
        Layout(name: "iPad split 814", widths: [814], isSplit: true, isLandscape: true),
        Layout(name: "iPad split 1194", widths: [1194], isSplit: true, isLandscape: true),
        Layout(name: "iPad split 500, microphone", widths: [500], isSplit: true, isLandscape: true, showsSplitVoice: true),
        Layout(name: "iPad split 814, microphone", widths: [814], isSplit: true, isLandscape: true, showsSplitVoice: true),
        Layout(name: "iPad split 1194, microphone", widths: [1194], isSplit: true, isLandscape: true, showsSplitVoice: true),
    ]

    /// Site names by their width at 13 pt; "working" has the Agent's ring and a seal for 12 scripts.
    private static let sites: [(name: String, width: CGFloat, working: Bool)] = [
        ("short", 70, false), ("long", 600, false), ("working", 150, true),
    ]

    private func morphTable(_ layout: Layout, width: CGFloat) -> Table {
        let columns = ["p", "height", "bottom34", "bottom21", "bottom0", "top"]
            + Self.sites.flatMap { site in ["width", "centre", "room"].map { "\(site.name).\($0)" } }
        let rows = (0...20).map { step -> [Double] in
            let p = CGFloat(step) / 20
            var row: [CGFloat] = [
                p,
                M.lerp(
                    M.expandedHeight(isSplit: layout.isSplit, isLandscape: layout.isLandscape),
                    M.collapsedHeight(collapsedFontSize: layout.fonts.pill), p
                ),
                M.bottomEdgeFromScreen(safeAreaBottom: 34, progress: p),
                M.bottomEdgeFromScreen(safeAreaBottom: 21, progress: p),
                M.bottomEdgeFromScreen(safeAreaBottom: 0, progress: p),
                M.topEdgeFromSafeArea(progress: p, isSplit: layout.isSplit),
            ]
            for site in Self.sites {
                let scripts = site.working ? 12 : 0
                let pillText = site.width * layout.fonts.pill / 13
                let full = M.expandedWidth(containerWidth: width, isSplit: layout.isSplit)
                let pill = M.collapsedWidth(
                    domainWidth: pillText, isAgentWorking: site.working, scriptCount: scripts, isSplit: layout.isSplit
                )
                let text = M.addressText(
                    progress: p, expandedWidth: full, collapsedWidth: pill,
                    expandedTextWidth: pillText * layout.fonts.full / layout.fonts.pill,
                    isSplit: layout.isSplit, showsSplitVoice: layout.showsSplitVoice,
                    leadingIconWidth: site.working ? 16 : 13,
                    sealWidth: site.working ? M.sealWidth(scriptCount: scripts) : 0
                )
                row += [M.lerp(full, pill, p), text.centerX, text.maxWidth]
            }
            return row.map { Double($0) }
        }
        return Table(name: layout.name, columns: columns, rows: rows)
    }

    private var commonTables: [Table] {
        [
            Table(
                name: "side buttons", columns: ["p", "opacity", "scale", "slot", "fieldLight", "fieldDark"],
                rows: (0...20).map { step in
                    let p = CGFloat(step) / 20
                    return [
                        p, M.sideButtonOpacity(progress: p), M.sideButtonScale(progress: p),
                        M.sideButtonSlotWidth(progress: p),
                        M.addressFieldFillOpacity(progress: p, isDark: false),
                        M.addressFieldFillOpacity(progress: p, isDark: true),
                    ].map { Double($0) }
                }
            ),
            Table(
                name: "pill height by text size", columns: ["text", "height"],
                rows: [11, 12, 13, 14, 15, 17, 19].map { [$0, Double(M.collapsedHeight(collapsedFontSize: $0))] }
            ),
            Table(
                name: "seal width by scripts", columns: ["scripts", "width"],
                rows: [1, 9, 10, 99, 100].map { [Double($0), Double(M.sealWidth(scriptCount: $0))] }
            ),
            Table(
                name: "page insets by bottom safe area", columns: ["safeArea", "portrait", "landscape"],
                rows: [0, 21, 34].map { area in
                    [area] + [false, true].map {
                        Double(M.expandedWebViewBottomInset(safeAreaBottom: area, isLandscape: $0))
                    }
                }
            ),
            Table(
                name: "page insets under a bar on top", columns: ["portrait", "landscape", "split"],
                rows: [[
                    M.expandedWebViewTopInset(isLandscape: false), M.expandedWebViewTopInset(isLandscape: true),
                    M.expandedWebViewTopInset(isSplit: true, isLandscape: true),
                ].map { Double($0) }]
            ),
            Table(
                name: "scroll rules", columns: ["travel", "flick", "minimize", "expand", "midpoint", "pageEnd", "hitHeight"],
                rows: [[
                    M.collapseTravel, M.flickVelocityThreshold, M.minimizeUpperThreshold, M.minimizeLowerThreshold,
                    M.settleMidpoint, M.pageEndTolerance, M.minHitTargetHeight,
                ].map { Double($0) }]
            ),
            Table(
                name: "settle spring, 1 to 0", columns: ["seconds", "p"],
                rows: (0...8).map { step in
                    let seconds = Double(step) * 0.05
                    return [seconds, Double(M.criticallyDampedSpringValue(from: 1, to: 0, elapsed: seconds))]
                }
            ),
        ]
    }

    private static let fixtureURL = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().appendingPathComponent("Fixtures/BrowserBar/geometry.txt")

    private func fixture() throws -> [String: Table] {
        Table.parse(try String(contentsOf: Self.fixtureURL, encoding: .utf8))
    }

    func testEveryNumberOfTheBarIsTheRecordedOne() throws {
        if ProcessInfo.processInfo.environment["RECORD_BAR_GEOMETRY"] == "1" {
            let tables = Self.layouts.map { morphTable($0, width: $0.widths[0]) } + commonTables
            try FileManager.default.createDirectory(
                at: Self.fixtureURL.deletingLastPathComponent(), withIntermediateDirectories: true
            )
            try tables.map(\.text).joined(separator: "\n").write(to: Self.fixtureURL, atomically: true, encoding: .utf8)
            XCTFail("Recorded \(Self.fixtureURL.path). Run again without RECORD_BAR_GEOMETRY.")
            return
        }

        let recorded = try fixture()
        var measured: [(case: String, table: Table)] = commonTables.map { ($0.name, $0) }
        for layout in Self.layouts {
            measured += layout.widths.map { ("\(layout.name) (at \(Int($0)))", morphTable(layout, width: $0)) }
        }
        XCTAssertEqual(Set(measured.map(\.table.name)), Set(recorded.keys), "The fixture has other cases.")

        var moved: [String] = []
        for (name, table) in measured {
            guard let old = recorded[table.name] else { continue }
            guard old.columns == table.columns, old.rows.count == table.rows.count,
                  old.rows.allSatisfy({ $0.count == table.columns.count })
            else {
                moved.append("\(name): the fixture has other rows or columns")
                continue
            }
            for (row, oldRow) in zip(table.rows, old.rows) {
                // The fixture keeps three decimals.
                for (index, column) in table.columns.enumerated() where !(abs(row[index] - oldRow[index]) < 0.002) {
                    moved.append(
                        "\(name), \(table.columns[0]) \(Table.format(row[0])), \(column): "
                            + "was \(Table.format(oldRow[index])), is \(Table.format(row[index]))"
                    )
                }
            }
        }
        XCTAssertTrue(
            moved.isEmpty,
            "\(moved.count) numbers of the browser bar moved:\n" + moved.prefix(30).joined(separator: "\n")
        )
    }

    /// The numbers above are only worth something if the bar is drawn with them: the real view, its size and place
    /// measured from its pixels.
    func testTheBarIsDrawnAtTheRecordedSizeAndPlace() throws {
        let recorded = try fixture()
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let app = AppModel(
            store: PersistentStore(
                fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()
            ),
            aiService: AIService()
        )
        app.browser.onPageContextChanged = nil
        // Longer than the widest pill, like the fixture's "long" site.
        let url = URL(string: "https://a-long-name-for-the-address-bar.of-a-forum.example.org/t/1")!
        app.browser.loadSamplePage("<!doctype html><title>Sample</title><p>Body</p>", at: url)

        let cases: [(table: String, size: CGSize, isSplit: Bool, isLandscape: Bool, safeArea: CGFloat)] = [
            ("portrait 320", CGSize(width: 320, height: 568), false, false, 0),
            ("portrait 390", CGSize(width: 390, height: 844), false, false, 34),
            ("landscape 568, 667, 844, 932", CGSize(width: 844, height: 390), false, true, 21),
            ("iPad split 814", CGSize(width: 814, height: 700), true, true, 20),
        ]
        for (name, size, isSplit, isLandscape, safeArea) in cases {
            let table = try XCTUnwrap(recorded[name])
            for step in [0, 5, 10, 15, 20] {
                func number(_ column: String) throws -> CGFloat {
                    CGFloat(table.rows[step][try XCTUnwrap(table.columns.firstIndex(of: column))])
                }
                let bar = PhoneMorphingBar(
                    app: app,
                    browser: app.browser,
                    browserAgent: app.browserAgent,
                    scriptStore: app.scriptStore,
                    voice: app.voice,
                    actions: BrowserActions(addForum: {}, openForum: { _ in }, showForumsHome: {}),
                    position: isSplit ? .top : .bottom,
                    split: isSplit
                        ? SplitBarContext(panelShown: false, pageColumnWidth: size.width, togglePanel: {}) : nil,
                    containerWidth: size.width,
                    safeAreaBottom: safeArea,
                    isLandscape: isLandscape,
                    progress: CGFloat(step) / 20,
                    reduceMotion: false,
                    reduceTransparency: true,
                    increasedContrast: false,
                    onEdit: {}
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: isSplit ? .top : .bottom)
                .ignoresSafeArea()
                .environment(\.dynamicTypeSize, .large)
                .environment(\.colorScheme, .light)

                let window = UIWindow(frame: CGRect(origin: .zero, size: size))
                let host = UIHostingController(rootView: bar)
                host.view.backgroundColor = .green
                window.rootViewController = host
                window.makeKeyAndVisible()
                host.view.frame = window.bounds
                host.view.layoutIfNeeded()
                let drawn = try drawnFrame(of: host.view)
                window.isHidden = true

                let what = "\(name), p \(Double(step) / 20)"
                XCTAssertEqual(drawn.width, try number("long.width"), accuracy: 1, "\(what): width")
                XCTAssertEqual(drawn.height, try number("height"), accuracy: 1, "\(what): height")
                XCTAssertEqual(drawn.midX, size.width / 2, accuracy: 1, "\(what): centre")
                if isSplit {
                    XCTAssertEqual(drawn.minY, try number("top"), accuracy: 1, "\(what): top edge")
                } else {
                    XCTAssertEqual(
                        size.height - drawn.maxY, try number("bottom\(Int(safeArea))"), accuracy: 1, "\(what): bottom edge"
                    )
                }
            }
        }
    }

    /// Everything that isn't the green ground.
    private func drawnFrame(of view: UIView) throws -> CGRect {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 3
        format.preferredRange = .standard
        let image = UIGraphicsImageRenderer(bounds: view.bounds, format: format).image { _ in
            view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
        }
        let source = try XCTUnwrap(image.cgImage)
        let (width, height) = (source.width, source.height)
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let drew = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            context.draw(source, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        XCTAssertTrue(drew)
        var (minX, minY, maxX, maxY) = (width, height, -1, -1)
        for y in 0..<height {
            for x in 0..<width where pixels[(y * width + x) * 4 + 2] > 100 || pixels[(y * width + x) * 4 + 1] < 150 {
                minX = min(minX, x); maxX = max(maxX, x)
                minY = min(minY, y); maxY = max(maxY, y)
            }
        }
        let frame = maxX < 0 ? nil : CGRect(
            x: CGFloat(minX) / 3, y: CGFloat(minY) / 3,
            width: CGFloat(maxX - minX + 1) / 3, height: CGFloat(maxY - minY + 1) / 3
        )
        return try XCTUnwrap(frame, "No bar was drawn.")
    }
}
