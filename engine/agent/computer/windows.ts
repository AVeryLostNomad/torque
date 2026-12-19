// Windows PowerShell hosts a fixed UIAutomationClient adapter. Inputs are JSON
// on stdin, never expanded by PowerShell, Add-Type, SendKeys, or a shell.
export const windowsAutomation = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Web.Extensions
$refs = @([System.Diagnostics.Process].Assembly.Location,
          [System.Windows.Automation.AutomationElement].Assembly.Location,
          [System.Windows.Automation.ControlType].Assembly.Location,
          [System.Windows.Rect].Assembly.Location,
          [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location)
Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Automation.Text;
public static class Computer {
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr w, uint flags);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr w, int a, out int value, int size);
  class Node {
    public int parent;
    public string role, name, identity;
    public List<string> actions = new List<string>();
  }
  public class Command { public int index; public string action, text; }
  static JavaScriptSerializer json = new JavaScriptSerializer();
  static List<AutomationElement> elements = new List<AutomationElement>();
  static List<Node> nodes = new List<Node>();
  static TreeWalker walker = TreeWalker.ControlViewWalker;
  static bool truncated;
  static IntPtr hwnd;
  static int pid;
  static Process app;
  static void Verify() {
    uint current; int cloaked;
    if (app.HasExited || !IsWindowVisible(hwnd) || IsIconic(hwnd) || GetAncestor(hwnd, 2) != hwnd ||
        DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) != 0 || cloaked != 0 ||
        GetWindowThreadProcessId(hwnd, out current) == 0 || current != pid) Environment.Exit(42);
  }
  static Node Describe(AutomationElement e, int parent) {
    var info = e.Current;
    if (info.ProcessId != pid) Environment.Exit(42);
    var type = info.ControlType;
    if (info.IsPassword || (type == ControlType.Edit &&
        e.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true) == AutomationElement.NotSupported)) Environment.Exit(43);
    var name = (info.Name ?? "").Replace('\r',' ').Replace('\n',' ').Replace('\t',' ');
    var id = String.Join(".", e.GetRuntimeId()) + ":" + info.AutomationId;
    var node = new Node { parent = parent, role = type.ProgrammaticName.Substring(12), name = name, identity = id };
    if (name.Length > 512 || id.Length > 256) { truncated = true; node.name = node.identity = ""; return node; }
    if (!info.IsEnabled || info.IsOffscreen) return node;
    var actions = node.actions;
    object p;
    if (parent < 0 || info.IsKeyboardFocusable) actions.Add("focus");
    if (name.Length != 0 && (type == ControlType.Button || type == ControlType.RadioButton ||
        type == ControlType.CheckBox || type == ControlType.Hyperlink) &&
        (e.TryGetCurrentPattern(InvokePattern.Pattern, out p) || e.TryGetCurrentPattern(TogglePattern.Pattern, out p))) actions.Add("press");
    if (type == ControlType.Edit && e.TryGetCurrentPattern(ValuePattern.Pattern, out p) && !((ValuePattern)p).Current.IsReadOnly) {
      actions.Add("replace");
      if (e.TryGetCurrentPattern(TextPattern.Pattern, out p) && ((TextPattern)p).SupportedTextSelection != SupportedTextSelection.None)
        actions.AddRange(new string[] {"key:Left", "key:Right", "key:Home", "key:End"});
    }
    if (e.TryGetCurrentPattern(ScrollPattern.Pattern, out p)) {
      var scroll = ((ScrollPattern)p).Current;
      if (scroll.VerticallyScrollable) actions.AddRange(new string[] {"scroll:up", "scroll:down", "key:PageUp", "key:PageDown"});
      if (scroll.HorizontallyScrollable) actions.AddRange(new string[] {"scroll:left", "scroll:right"});
    }
    return node;
  }
  static void Visit(AutomationElement e, int parent, int depth) {
    int index = nodes.Count;
    elements.Add(e); nodes.Add(Describe(e, parent));
    for (var child = walker.GetFirstChild(e); child != null; child = walker.GetNextSibling(child)) {
      if (depth == 16 || nodes.Count >= 192) { truncated = true; break; }
      Visit(child, index, depth + 1);
    }
  }
  static void Check(int index) {
    for (int i = index; i >= 0; i = nodes[i].parent) {
      var node = nodes[i]; var e = elements[i];
      if (json.Serialize(Describe(e, node.parent)) != json.Serialize(node)) Environment.Exit(42);
      if (node.parent >= 0 && !Automation.Compare(walker.GetParent(e), elements[node.parent])) Environment.Exit(42);
    }
    if (!Automation.Compare(AutomationElement.FromHandle(hwnd), elements[0])) Environment.Exit(42);
    Verify();
  }
  static void Move(TextPattern text, string key, int index) {
    var selection = text.GetSelection();
    if (selection.Length != 1) Environment.Exit(45);
    var range = selection[0];
    var start = TextPatternRangeEndpoint.Start; var end = TextPatternRangeEndpoint.End;
    bool collapsed = range.CompareEndpoints(start, range, end) == 0;
    if (key == "key:Home" || key == "key:End") {
      var document = text.DocumentRange;
      range = document.Clone();
      if (key == "key:Home") range.MoveEndpointByRange(end, document, start);
      else range.MoveEndpointByRange(start, document, end);
    } else if (collapsed) {
      range.Move(TextUnit.Character, key == "key:Right" ? 1 : -1);
    } else if (key == "key:Right") range.MoveEndpointByRange(start, range, end);
    else range.MoveEndpointByRange(end, range, start);
    Check(index); range.Select();
  }
  public static void Run() {
    string[] parts = Console.ReadLine().Split(':');
    hwnd = new IntPtr(Int64.Parse(parts[1])); pid = Int32.Parse(parts[0]);
    app = Process.GetProcessById(pid);
    string process = app.ProcessName + ":" + app.StartTime.ToFileTimeUtc();
    Verify();
    var root = AutomationElement.FromHandle(hwnd);
    if (root.Current.NativeWindowHandle != hwnd.ToInt64()) Environment.Exit(42);
    Visit(root, -1, 0);
    Console.WriteLine(json.Serialize(new { process, truncated, nodes }));
    string input = Console.ReadLine();
    if (input == null) Environment.Exit(0);
    var cmd = json.Deserialize<Command>(input);
    var i = cmd.index; var action = cmd.action;
    if (!nodes[i].actions.Contains(action)) Environment.Exit(42);
    var e = elements[i]; object pattern;
    switch (action) {
      case "focus":
        Check(i);
        if (GetForegroundWindow() != hwnd && (!SetForegroundWindow(hwnd) || GetForegroundWindow() != hwnd)) Environment.Exit(45);
        if (i != 0) { Check(i); e.SetFocus(); }
        return;
      case "replace":
        var field = (ValuePattern)e.GetCurrentPattern(ValuePattern.Pattern);
        Check(i); field.SetValue(cmd.text); return;
      case "press":
        if (e.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) { Check(i); ((InvokePattern)pattern).Invoke(); }
        else {
          var toggle = (TogglePattern)e.GetCurrentPattern(TogglePattern.Pattern);
          Check(i); toggle.Toggle();
        }
        return;
      case "key:Left": case "key:Right": case "key:Home": case "key:End":
        Move((TextPattern)e.GetCurrentPattern(TextPattern.Pattern), action, i); return;
      default:
        var scroll = (ScrollPattern)e.GetCurrentPattern(ScrollPattern.Pattern);
        var x = ScrollAmount.NoAmount; var y = ScrollAmount.NoAmount;
        switch (action) {
          case "scroll:left": x = ScrollAmount.SmallDecrement; break;
          case "scroll:right": x = ScrollAmount.SmallIncrement; break;
          case "scroll:up": y = ScrollAmount.SmallDecrement; break;
          case "scroll:down": y = ScrollAmount.SmallIncrement; break;
          case "key:PageUp": y = ScrollAmount.LargeDecrement; break;
          case "key:PageDown": y = ScrollAmount.LargeIncrement; break;
          default: Environment.Exit(45); return;
        }
        Check(i); scroll.Scroll(x, y); return;
    }
  }
}
'@
[Computer]::Run()
[Environment]::Exit(10)
`
