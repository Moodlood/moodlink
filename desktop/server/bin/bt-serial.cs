using System;
using System.IO.Ports;
using System.Threading;

namespace MoodLinkBluetooth
{
    class Program
    {
        static SerialPort _port;

        static void Main(string[] args)
        {
            if (args.Length == 0)
            {
                Console.Error.WriteLine("Error: Missing COM port argument");
                Console.Error.Flush();
                return;
            }

            string portName = args[0];

            try
            {
                _port = new SerialPort(portName, 9600, Parity.None, 8, StopBits.One);
                _port.DtrEnable = true;
                _port.RtsEnable = true;
                _port.DataReceived += new SerialDataReceivedEventHandler(DataReceivedHandler);
                _port.Open();

                Console.WriteLine("READY");
                Console.Out.Flush();

                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    if (_port.IsOpen)
                    {
                        _port.WriteLine(line);
                    }
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Error: " + ex.Message);
                Console.Error.Flush();
            }
            finally
            {
                if (_port != null && _port.IsOpen)
                {
                    try { _port.Close(); } catch { }
                }
            }
        }

        private static void DataReceivedHandler(object sender, SerialDataReceivedEventArgs e)
        {
            try
            {
                SerialPort sp = (SerialPort)sender;
                string indata = sp.ReadLine();
                Console.WriteLine(indata);
                Console.Out.Flush();
            }
            catch (Exception) { }
        }
    }
}
