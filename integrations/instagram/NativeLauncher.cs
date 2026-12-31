using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

// A binary stdio proxy: Chrome launches an executable, without cmd.exe parsing.
internal static class NativeLauncher
{
    private static async Task Pump(Stream source, Stream destination)
    {
        byte[] buffer = new byte[65536];
        int count;
        while ((count = await source.ReadAsync(buffer, 0, buffer.Length)) != 0)
        {
            await destination.WriteAsync(buffer, 0, count);
            // Native messaging is interactive. A small frame must be visible
            // immediately, without waiting for EOF or a full stream buffer.
            await destination.FlushAsync();
        }
    }

    private static string Quote(string value)
    {
        if (value.IndexOf('"') >= 0 || value.IndexOf('\r') >= 0 ||
            value.IndexOf('\n') >= 0 || value.EndsWith("\\"))
            throw new ArgumentException("Invalid launcher argument.");
        return "\"" + value + "\"";
    }

    private static int Main(string[] args)
    {
        try
        {
            string directory = AppDomain.CurrentDomain.BaseDirectory;
            File.WriteAllText(Path.Combine(directory, "launcher-entry.txt"), "executable-entered\n");
            if (args.Length < 1 || args.Length > 2 ||
                !Regex.IsMatch(args[0], @"\Achrome-extension://[a-p]{32}/\z") ||
                (args.Length == 2 && !Regex.IsMatch(args[1], @"\A--parent-window=\d+\z")))
                return 2;

            string[] paths = File.ReadAllLines(Path.Combine(directory, "native-launcher.paths"), Encoding.UTF8);
            if (paths.Length != 2 || !Path.IsPathRooted(paths[0]) || !Path.IsPathRooted(paths[1]) ||
                !File.Exists(paths[0]) || !File.Exists(paths[1])) return 3;

            var start = new ProcessStartInfo(paths[0]);
            start.Arguments = Quote(paths[1]) + " " + Quote(args[0]);
            if (args.Length == 2) start.Arguments += " " + Quote(args[1]);
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.WorkingDirectory = directory;
            using (Process child = Process.Start(start))
            {
                Task input = Task.Run(async delegate {
                    try { await Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream); }
                    catch (IOException) { }
                    finally { try { child.StandardInput.Close(); } catch (InvalidOperationException) { } }
                });
                Task output = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
                Task errors = Pump(child.StandardError.BaseStream, Console.OpenStandardError());
                Task.WaitAny(input, output);
                if (!child.WaitForExit(5000)) child.Kill();
                Task.WaitAll(output, errors);
                return child.ExitCode;
            }
        }
        catch
        {
            Console.Error.WriteLine("Visual Siphon Instagram launcher failed. Reinstall the local native bridge.");
            return 1;
        }
    }
}
